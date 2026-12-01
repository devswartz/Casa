/*
 * Manager/worker teams on the Claude page. Rendering only: pure functions from
 * API data to HTML, so the live page, the self-tests and tools/design shots
 * draw the same thing.
 *
 * What Devon sees (his spec, 2026-12-01):
 *   - the session list pins one card per manager, with a compact team summary
 *     ("3 working · 1 waiting on manager · 2 done"); its workers are folded
 *     under it and shown only on a tap;
 *   - a manager's view has a collapsible team panel: the tree, each worker's
 *     state, model, scope, branch, context meter and use, the "ask before
 *     deploy" toggle and the team's total;
 *   - a worker's view is read-only: no composer, one Stop button.
 */
import { svg } from './icons.js?v=25';
import { esc } from './parts.js?v=25';
import { ago, ktok, wu as wu0 } from './usage-view.js?v=25';

/** Weighted use; a small non-zero amount must not read as zero. */
const wu = (x) => (x != null && x > 0 && x < 0.01 ? '&lt;0.01' : wu0(x)); // HTML: it is inserted as markup

/** Worker states, as words and a tone. `asking` reads from the manager's side. */
export const STATE = {
  working: ['Working', 'run'], asking: ['Waiting on manager', 'wait'], done: ['Done', 'ok'], merged: ['Merged', 'ok'],
  blocked: ['Blocked', 'bad'], failed: ['Failed', 'bad'], stopped: ['Stopped', 'idle'], lost: ['Lost', 'bad'], rotated: ['Handed over', 'idle'],
};
export const stateOf = (m) => (m.waiting > 0 || m.team_wait > 0 ? 'asking' : (m.state ?? m.team_state ?? 'working'));
export function stateBadge(m) {
  const [label, cls] = STATE[stateOf(m)] || [stateOf(m), 'idle'];
  return `<span class="cbadge ${cls}">${esc(label)}</span>`;
}

/** The counts the list card and the panel header show, from session rows. */
export function summarize(rows) {
  const c = { working: 0, waiting: 0, done: 0, failed: 0, stopped: 0 };
  for (const r of rows) {
    const st = stateOf(r);
    if (st === 'asking') c.waiting += 1;
    else if (st === 'working') c.working += 1;
    else if (st === 'done' || st === 'merged') c.done += 1;
    else if (st === 'failed' || st === 'blocked' || st === 'lost') c.failed += 1;
    else if (st === 'stopped') c.stopped += 1;
  }
  return c;
}

export function summaryLine(c) {
  const parts = [];
  if (c.working) parts.push(`${c.working} working`);
  if (c.waiting) parts.push(`${c.waiting} waiting on manager`);
  if (c.done) parts.push(`${c.done} done`);
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.stopped) parts.push(`${c.stopped} stopped`);
  return parts.join(' · ') || 'No workers yet';
}

/** Session rows -> the top managers of the list, each with its team (rows whose root is it). */
export function teamsOf(sessions = []) {
  const managers = sessions.filter((s) => s.role === 'manager' && !s.parent_id && !s.rotated_to);
  return managers.map((m) => ({ manager: m, members: sessions.filter((s) => s.parent_id && s.root_id === m.id) }));
}

/** Members in tree order (depth-first from the root), each with its depth. */
export function treeOrder(rootId, members) {
  const kids = new Map();
  for (const m of members) {
    const p = m.parent ?? m.parent_id;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(m);
  }
  const out = [];
  const walk = (id, d) => {
    for (const k of (kids.get(id) || []).sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))) { out.push({ m: k, d }); walk(k.id, d + 1); }
  };
  walk(rootId, 1);
  // Anything whose parent is missing (a rotation in flight) still shows.
  for (const m of members) if (!out.some((x) => x.m === m)) out.push({ m, d: 1 });
  return out;
}

const roleWord = (r) => (r === 'manager' ? 'Sub-manager' : r === 'deploy' ? 'Deploy' : 'Worker');
const scopeText = (scope) => (Array.isArray(scope) && scope.length ? scope.map((p) => p || 'everything').join(', ') : '');
const parseScope = (s) => { if (Array.isArray(s)) return s; try { return JSON.parse(s || '[]'); } catch { return []; } };

// ---------------------------------------------------------------- the list ---
/**
 * One pinned card per manager. `open` = its workers are unfolded. `meta` is
 * the row's own badge and time markup, from claude-view (so the list keeps one
 * look). Workers fold under it in tree order; a tap opens one read-only.
 */
export function teamCardHtml({ manager, members }, { open = false, badge = '', when = '', where = '', suffix = '' } = {}) {
  const c = summarize(members);
  // What needs Devon comes first; the team summary is the quiet default. The seed prompt never shows here.
  const need = manager.pending > 0 ? (manager.pending === 1 ? 'Needs your answer' : `${manager.pending} need your answer`) : '';
  const tone = need || c.waiting ? 'wait' : c.failed ? 'bad' : c.working ? 'run' : '';
  const rows = open ? treeOrder(manager.id, members).map(({ m, d }) => {
    const st = stateOf(m);
    return `<button class="crow cwk ${esc(st)}" data-sid="${esc(m.id)}" type="button" style="--d:${d - 1}">
      <span class="crow-t"><b>${esc(m.title)}</b>${stateBadge(m)}</span>
      <span class="crow-s">${m.role !== 'worker' ? `<span class="cwrole">${esc(roleWord(m.role))}</span>` : ''}${m.model ? `<span class="cmodel">${esc(m.model)}</span>` : ''}${scopeText(parseScope(m.scope)) ? `<span class="cscope">${esc(scopeText(parseScope(m.scope)))}</span>` : ''}</span></button>`;
  }).join('') : '';
  return `<div class="cteam${tone ? ` ${tone}` : ''}">
    <button class="crow cmgr ${esc(manager.status)}" data-sid="${esc(manager.id)}" type="button">
      <span class="crow-t"><i class="cmgr-ic" title="Manager">${svg('account_tree')}</i><b class="cmgr-n">${esc(manager.title)}${suffix ? `<s>${esc(suffix)}</s>` : ''}</b>${badge}</span>
      <span class="crow-s">${need ? `<span class="cneed">${esc(need)}</span>` : `<span class="csum">${esc(summaryLine(c))}</span>`}${where}${when}</span>
    </button>
    <div class="cteam-f">${members.length ? `<button class="cfold" type="button" data-team-fold="${esc(manager.id)}" aria-expanded="${open}">${open ? 'Hide' : 'Show'} the team<s>${members.length}</s><i class="cchev">${svg('chevron_right')}</i></button>` : '<span class="cfold-sp"></span>'}<button class="carch" type="button" data-archive="${esc(manager.id)}" aria-label="Archive ${esc(manager.title)}${members.length ? ' and its team' : ''}">Archive</button></div>
    ${open ? `<div class="cwks">${rows}</div>` : ''}
  </div>`;
}

// -------------------------------------------------------------- the panel ---
function meterBar(ctx, cap = 200_000) {
  if (ctx == null) return '<i class="ubar"><i style="width:0"></i></i>';
  const k = Math.min(1, ctx / cap);
  return `<i class="ubar${ctx > cap ? ' over' : ''}"><i style="width:${(k * 100).toFixed(1)}%"></i></i>`;
}

/** The account chip on a worker: only when the runner CHOSE one (it has several), so a one-account machine shows nothing new. */
export function acctChip(m) {
  return m?.account_reason && m.account ? `<span class="cacct">${esc(m.account)}</span>` : '';
}

function memberHtml(m, d, self) {
  const st = stateOf(m);
  const scope = scopeText(m.scope);
  const report = m.report?.summary ? `<p class="cmrep">${esc(String(m.report.summary).slice(0, 240))}</p>` : '';
  return `<button class="cmem ${esc(st)}${m.id === self ? ' self' : ''}" type="button" data-sid="${esc(m.id)}" style="--d:${d - 1}">
    <span class="cmem-t"><b>${esc(m.title)}</b>${stateBadge(m)}</span>
    <span class="cmem-s">${m.role !== 'worker' ? `<span class="cwrole">${esc(roleWord(m.role))}</span>` : ''}<span class="cmodel">${esc(m.model || 'default')}</span>${acctChip(m)}${scope ? `<span class="cscope">${esc(scope)}</span>` : ''}${m.branch ? `<span class="cbranch">${esc(m.branch)}</span>` : ''}</span>
    <span class="cmem-m">${meterBar(m.ctx)}<span>${m.ctx != null ? `${ktok(m.ctx)} context` : 'no usage yet'}${m.cache ? ` · ${m.cache === 'warm' ? 'warm' : 'cold'}` : ''}${m.weighted != null ? ` · ${wu(m.weighted)} wu` : ''}</span></span>
    ${m.model_reason ? `<span class="cmem-r">${esc(m.model_reason)}</span>` : ''}
    ${m.account_reason ? `<span class="cmem-r">Account: ${esc(m.account_reason)}</span>` : ''}
    ${report}
  </button>`;
}

/**
 * The team panel, for a manager's view and (read-only, with Stop) a worker's.
 *   team   GET …/sessions/:id/team (or the `team` field of a session read)
 *   self   the session being viewed
 *   open   expanded
 *   defaults  the project's settings (managers only: the editable defaults)
 */
export function teamPanelHtml(team, { self, open = true, defaults = null, isManager = false } = {}) {
  if (!team) return '';
  const root = team.root;
  const tree = treeOrder(root?.id, team.members || []);
  const c = team.summary ? { ...team.summary } : summarize(team.members || []);
  const share = root && team.totals?.weighted ? (root.weighted ?? 0) / team.totals.weighted : null;
  const head = `<button class="cpanel-h" type="button" data-panel aria-expanded="${open}">${svg('account_tree')}<b>Team</b><s>${esc(summaryLine(c))}</s><i class="cchev">${svg('chevron_right')}</i></button>`;
  if (!open) return `<section class="cpanel shut">${head}</section>`;
  const toggle = isManager && root ? `<label class="ctoggle"><input type="checkbox" data-askdeploy${root.ask_deploy ? ' checked' : ''}><span><b>Ask before deploy</b><s>${root.ask_deploy ? 'A deploy waits for your OK on this phone.' : 'The manager deploys on its own.'}</s></span></label>` : '';
  const mgrRow = root && root.id !== self ? `<button class="cmem mgr" type="button" data-sid="${esc(root.id)}"><span class="cmem-t"><i class="cmgr-ic">${svg('account_tree')}</i><b>${esc(root.title)}</b><span class="cbadge idle">Manager</span></span></button>` : '';
  const body = tree.length ? tree.map(({ m, d }) => memberHtml(m, d, self)).join('') : '<p class="cline">No workers yet. The manager starts them as it splits the work.</p>';
  const totals = `<p class="cteam-tot">Team use <b>${wu(team.totals?.weighted ?? null)} wu</b>${share != null ? ` · manager ${Math.round(share * 100)}%` : ''}${root?.ctx != null ? ` · manager context ${ktok(root.ctx)}` : ''}</p>`;
  return `<section class="cpanel">${head}<div class="cpanel-b">${toggle}${mgrRow}<div class="cmems">${body}</div>${totals}${isManager && defaults ? defaultsHtml(defaults) : ''}</div></section>`;
}

/** Per-project team defaults: manager mode by default, ask before deploy, the three model tiers. */
export function defaultsHtml(d, saved = null) {
  const m = d.models || {};
  return `<details class="cdefs"><summary>Defaults for ${esc(d.project)}</summary>
    <form data-form="tdefs" data-runner="${esc(d.runner)}" data-project="${esc(d.project)}">
      <label class="ctoggle"><input type="checkbox" name="manager_default"${d.manager_default ? ' checked' : ''}><span><b>Start new sessions as a manager</b></span></label>
      <label class="ctoggle"><input type="checkbox" name="ask_deploy"${d.ask_deploy ? ' checked' : ''}><span><b>New managers ask before deploy</b></span></label>
      <div class="ctiers">${[['light', 'Light', 'search, reading, mechanical'], ['standard', 'Standard', 'ordinary work'], ['heavy', 'Heavy', 'hard design, debugging']].map(([k, l, h]) =>
        `<label><span>${l}<s>${h}</s></span><input name="${k}" value="${esc(m[k] || '')}" autocomplete="off" spellcheck="false"></label>`).join('')}</div>
      ${saved ? `<p class="cline ${saved.ok ? '' : 'bad'}">${esc(saved.text)}</p>` : ''}
      <button class="cnew csave" type="submit">Save defaults</button>
    </form></details>`;
}

// ------------------------------------------------------------ a worker ---
/** The top of a worker's view: who it answers to, its task, its report, and Stop. */
export function workerHeadHtml(s, team) {
  const root = team?.root;
  const parent = (team?.members || []).find((m) => m.id === s.parent_id) || (root?.id === s.parent_id ? root : null);
  const me = (team?.members || []).find((m) => m.id === s.id) || { ...s, state: s.team_state, waiting: s.team_wait };
  const live = ['working', 'asking'].includes(stateOf(me));
  let report = null;
  try { report = typeof s.report === 'string' ? JSON.parse(s.report) : s.report; } catch { /* none */ }
  return `<div class="cwhead">
    <p class="cwof">${svg('account_tree')}<span>${esc(roleWord(s.role))} for <a href="#claude/${esc(s.parent_id)}" data-sid="${esc(s.parent_id)}">${esc(parent?.title || 'its manager')}</a></span>${stateBadge(me)}</p>
    <div class="cwmeta">${s.model ? `<span class="cmodel">${esc(s.model)}</span>` : ''}${acctChip(s)}${scopeText(parseScope(s.scope)) ? `<span class="cscope">${esc(scopeText(parseScope(s.scope)))}</span>` : ''}${s.branch ? `<span class="cbranch">${esc(s.branch)}</span>` : ''}</div>
    ${s.model_reason ? `<p class="cmem-r">Model: ${esc(s.model_reason)}</p>` : ''}
    ${s.account_reason ? `<p class="cmem-r">Account: ${esc(s.account_reason)}</p>` : ''}
    ${s.task ? `<details class="tout"><summary>Task</summary><pre>${esc(s.task)}</pre></details>` : ''}
    ${report ? `<div class="cwrep ${esc(report.status)}"><b>Report · ${esc(report.status)}</b><p>${esc(report.summary)}</p>${report.tests ? `<p class="tdesc">Tests: ${esc(report.tests)}</p>` : ''}</div>` : ''}
    ${live ? '<button class="cwstop" type="button" data-wstop>Stop this worker</button>' : ''}
  </div>`;
}

/** The read-only notice that takes the composer's place in a worker's view. */
export const WORKER_LOCK = 'Workers answer only to their manager. Tell the manager instead.';

/** What a worker's view has where the composer would be: a note, no input. */
export function workerBarHtml() {
  return `<div class="ccomp cwlock"><p class="cnote lock">${svg('visibility')}<span>${esc(WORKER_LOCK)}</span></p></div>`;
}

// ------------------------------------------------------- log event kinds ---
/** The team's own events in a transcript (a worker's question, its answer, a state change). */
export function teamEventHtml(e) {
  if (e.k === 'wask') return `<div class="cwask">${svg('forum')}<span><b>Asked its manager</b>${esc(e.text)}</span></div>`;
  if (e.k === 'wanswer') {
    if (e.by === 'manager') return `<div class="cwask ans">${svg('forum')}<span><b>Manager answered</b>${esc(e.text || (e.decision === 'allow' ? 'Allowed' : 'Declined'))}</span></div>`;
    return '';
  }
  if (e.k === 'team') {
    const [label] = STATE[e.state] || [e.state];
    return `<div class="cline${['failed', 'blocked', 'lost'].includes(e.state) ? ' bad' : ''}">${esc(label)}${e.detail ? ` · ${esc(e.detail)}` : ''}</div>`;
  }
  return null;
}

/** One line for the manager's team tool calls in its transcript. */
export function teamToolLine(name, i = {}) {
  switch (name) {
    case 'mcp__casa__start_worker': return `${i.title || String(i.task || '').split('\n')[0]}${i.model ? ` · ${i.model}` : ''}`;
    case 'mcp__casa__message_worker': return `${i.id}: ${i.text}`;
    case 'mcp__casa__get_result':
    case 'mcp__casa__merge_worker':
    case 'mcp__casa__stop_worker': return String(i.id ?? '');
    case 'mcp__casa__wait_for_workers': return i.ids?.length ? i.ids.join(', ') : `all · ${i.mode || 'any'}`;
    default: return '';
  }
}

// ============================================================ project rows ===
/*
 * The redesigned list (REVIEW.md section 3): one row per manager. A lettered
 * tile in the project's own hue, a state dot, ONE line of what it is doing now,
 * and a crew bar: a segment per worker, coloured by state.
 * One colour per meaning: amber = needs you, cyan = working, green = done,
 * red = fault. Grey = stopped or not started.
 */

/** A stable hue (0-359) from a name: the same project is the same colour on every device. */
export function hueOf(name) {
  let h = 2166136261;
  for (const ch of String(name || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 360;
}
const letterOf = (name) => (String(name || '').trim().match(/[\p{L}\p{N}]/u)?.[0] || '?').toUpperCase();

/** A worker's state as the one of five tones the crew bar and chips use. */
export function toneOf(m) {
  const st = stateOf(m);
  if (st === 'asking') return 'wait';
  if (st === 'working') return 'run';
  if (st === 'done' || st === 'merged') return 'ok';
  if (st === 'failed' || st === 'blocked' || st === 'lost') return 'bad';
  return 'idle';
}

const CREW_MAX = 12;
/** "2 working · 1 asking · 3 done": short, for under the crew bar. */
export function crewWords(c) {
  const parts = [];
  if (c.working) parts.push(`${c.working} working`);
  if (c.waiting) parts.push(`${c.waiting} asking`);
  if (c.done) parts.push(`${c.done} done`);
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.stopped) parts.push(`${c.stopped} stopped`);
  return parts.join(' · ');
}

/** One segment per worker, in the order they started; past CREW_MAX the rest are counted. */
export function crewBarHtml(members) {
  if (!members.length) return '';
  const ms = [...members].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  const shown = ms.slice(0, CREW_MAX);
  const segs = shown.map((m) => `<i class="${toneOf(m)}" title="${esc(`${m.title}: ${(STATE[stateOf(m)] || [stateOf(m)])[0]}`)}"></i>`).join('');
  const more = ms.length > shown.length ? `<em>+${ms.length - shown.length}</em>` : '';
  return `<span class="pcrew" role="img" aria-label="${esc(crewWords(summarize(members)))}">${segs}${more}<span>${esc(crewWords(summarize(members)))}</span></span>`;
}

/**
 * What the project is doing right now, as [text, tone]. Order = what matters
 * to Devon: a question, a fault, workers running, a finished team, ready.
 * `manager.activity` (a latest line from the runner) wins over the guess.
 */
export function activityLine(manager, members = []) {
  const c = summarize(members);
  const live = members.filter((m) => stateOf(m) === 'working');
  if (manager.pending > 0) return [manager.pending === 1 ? 'Needs your answer' : `${manager.pending} need your answer`, 'wait'];
  if (manager.status === 'fault') return ['Stopped by the billing guard', 'bad'];
  if (manager.activity) return [String(manager.activity), live.length || ['running', 'starting'].includes(manager.status) ? 'run' : ''];
  if (c.waiting) return [`${c.waiting} worker${c.waiting === 1 ? '' : 's'} waiting on the manager`, 'wait'];
  if (c.failed) return [`${c.failed} worker${c.failed === 1 ? '' : 's'} failed`, 'bad'];
  if (live.length) return [`${live[0].title}${live.length > 1 ? ` and ${live.length - 1} more` : ''}`, 'run'];
  if (['running', 'starting'].includes(manager.status)) return ['Working', 'run'];
  if (c.done) return [`Team finished: ${c.done} worker${c.done === 1 ? '' : 's'} done`, 'ok'];
  return ['Ready for you', ''];
}

/**
 * The project row. `where` = the machine's name (only when there is more than
 * one), `when` = the last-activity label ("32m"), `suffix` = "· 2" for a second
 * live manager on a project. The whole row is one button to the manager's chat.
 */
export function projectRowHtml({ manager, members = [] }, { where = '', when = '', suffix = '', account = '' } = {}) {
  const name = manager.title || manager.project || 'Project';
  const [line, tone] = activityLine(manager, members);
  const working = tone === 'run';
  const state = tone === 'wait' ? 'Needs you' : tone === 'bad' ? 'Fault' : working ? 'Working' : '';
  const dot = tone || 'idle';
  return `<button class="prow ${tone}" type="button" data-sid="${esc(manager.id)}" style="--h:${hueOf(manager.project || name)}">
    <span class="ptile" aria-hidden="true">${esc(letterOf(name))}</span>
    <span class="pname"><b>${esc(name)}</b>${suffix ? `<s>${esc(suffix)}</s>` : ''}</span>
    <span class="pst"><i class="pdot ${dot}"></i>${esc(state || when)}</span>
    <span class="pln"><em class="${tone}">${esc(line)}</em>${where ? ` · ${esc(where)}` : ''}${account ? ` · ${esc(account)}` : ''}</span>
    ${crewBarHtml(members)}
  </button>`;
}

// ============================================================= team strip ===
/** Working first, then asking, failed, done, stopped. */
const ORDER = { run: 0, wait: 1, bad: 2, ok: 3, idle: 4 };
const byNeed = (a, b) => ORDER[toneOf(a)] - ORDER[toneOf(b)] || (a.created_at ?? 0) - (b.created_at ?? 0);

/**
 * The chips under the chat header: the manager (from a worker's view), then
 * workers that matter first. Past `max`, "+N" opens the team page. Empty when
 * there is no team, so a plain chat shows nothing.
 */
export function teamStripHtml(team, { self = '', max = 2 } = {}) {
  const members = team?.members || [];
  const root = team?.root;
  if (!members.length || !root) return '';
  const rootId = root.id;
  const sorted = [...members].sort(byNeed);
  const shown = sorted.slice(0, max);
  const hidden = sorted.length - shown.length;
  const chip = (m, label) => `<button class="tchip ${toneOf(m)}${m.id === self ? ' self' : ''}" type="button" data-sid="${esc(m.id)}" title="${esc(`${m.title}: ${(STATE[stateOf(m)] || [stateOf(m)])[0]}`)}"><i></i><span>${esc(label ?? m.title)}</span></button>`;
  const mgr = rootId !== self ? chip({ ...root, state: 'idle' }, 'Manager').replace(/class="tchip idle/, 'class="tchip mgr') : '';
  return `<nav class="tstrip" aria-label="Team">${mgr}${shown.map((m) => chip(m)).join('')}<button class="tchip more" type="button" data-team-page="${esc(rootId)}">${hidden > 0 ? `+${hidden}` : 'Team'}</button></nav>`;
}

// ============================================================== team page ===
/** The first line of a worker's report, or how long since it did anything. */
export function workerLine(m, now = Date.now()) {
  if (m.latest) return String(m.latest).split('\n')[0].slice(0, 160);
  const sum = m.report?.summary;
  if (sum) return String(sum).split('\n').find((l) => l.trim())?.slice(0, 160) || '';
  const st = stateOf(m);
  if (st === 'working' && m.last_activity) return `Active ${ago(m.last_activity, now)}`;
  if (st === 'asking') return 'Waiting for the manager to answer';
  if (m.last_activity) return `${(STATE[st] || [st])[0]} ${ago(m.last_activity, now)}`;
  return '';
}

const GROUPS = [['working', 'Working', ['run', 'wait']], ['done', 'Done', ['ok']], ['stopped', 'Stopped', ['bad', 'idle']]];

/** `#claude/<id>/team`: every worker, grouped Working / Done / Stopped, each with its latest line. */
export function teamPageHtml(team, { self = '', now = Date.now() } = {}) {
  const root = team?.root;
  const members = team?.members || [];
  const c = team?.summary ? { ...team.summary } : summarize(members);
  const head = `<div class="chead"><button class="back" data-back type="button" aria-label="Back">${svg('chevron_left')}<span>Back</span></button>
    <span class="chead-t"><b>Team</b><s>${esc(root?.title || '')}${members.length ? ` · ${esc(summaryLine(c))}` : ''}</s></span></div>`;
  if (!members.length) return `${head}<p class="cline">No workers yet. The manager starts them as it splits the work.</p>`;
  const groups = GROUPS.map(([key, label, tones]) => {
    const list = members.filter((m) => tones.includes(toneOf(m))).sort(byNeed);
    if (!list.length) return '';
    return `<section class="tgrp ${key}"><h3>${label}<s>${list.length}</s></h3>${list.map((m) => {
      const tone = toneOf(m);
      const st = stateOf(m);
      const word = ['asking', 'failed', 'blocked', 'lost', 'rotated'].includes(st) ? `<span class="tw ${tone}">${esc(STATE[st][0])}</span>` : '';
      return `<button class="tw-row ${tone}${m.id === self ? ' self' : ''}" type="button" data-sid="${esc(m.id)}"><i class="pdot ${tone}"></i><span class="tw-b"><b>${esc(m.title)}</b>${word}</span><span class="tw-l">${esc(workerLine(m, now))}</span></button>`;
    }).join('')}</section>`;
  }).join('');
  return `${head}${root && root.id !== self ? `<button class="tw-row mgr" type="button" data-sid="${esc(root.id)}"><span class="tw-b"><b>${esc(root.title)}</b><span class="tw idle">Manager</span></span></button>` : ''}${groups}`;
}
