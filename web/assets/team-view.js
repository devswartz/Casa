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
import { svg } from './icons.js?v=146';
import { esc } from './parts.js?v=146';
import { ago } from './usage-view.js?v=146';

/** Worker states, as words and a tone. `asking` reads from the manager's side. */
export const STATE = {
  working: ['Working', 'run'], asking: ['Waiting on manager', 'held'], done: ['Done', 'ok'], merged: ['Merged', 'ok'],
  blocked: ['Blocked', 'bad'], failed: ['Failed', 'bad'], stopped: ['Stopped', 'idle'], lost: ['Lost: needs resume', 'warn'], rotated: ['Handed over', 'idle'],
  offline: ['Runner offline', 'idle'],
};
/**
 * team_state is what the worker last REPORTED; it only changes when a report
 * arrives, so a worker whose session died (status 'lost'/'error'/'done') or whose
 * machine is gone (`runner_offline`, set from the runner list) keeps saying
 * 'working' forever. A claimed-live state is never trusted over the session's
 * own status: those workers read 'lost' / 'offline', and are never counted as
 * running. The stored team_state is untouched.
 */
export const ACTIVE = ['working', 'asking'];
/** Reported as running but its session is gone. */
export const claimedDead = (m) => stateOf(m) === 'lost' && ACTIVE.includes(m.state ?? m.team_state ?? 'working');
export function stateOf(m) {
  const claimed = m.state ?? m.team_state ?? 'working';
  if (ACTIVE.includes(claimed) || m.waiting > 0 || m.team_wait > 0) {
    // 'done': its session ended while it was mid-task (a runner crash filed it so): lost, never "Active 1 day 22 h ago".
    if (m.status === 'lost' || m.status === 'error' || m.status === 'done') return 'lost';
    if (m.runner_offline) return 'offline';
  }
  return m.waiting > 0 || m.team_wait > 0 ? 'asking' : claimed;
}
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
    else if (st === 'failed' || st === 'blocked') c.failed += 1;   // only what the worker itself reported
    else if (st === 'stopped') c.stopped += 1;
    else if (st === 'lost') c.lost = (c.lost ?? 0) + 1;            // the runner lost it mid-task: needs resume, never "working"
    else if (st === 'offline') c.offline = (c.offline ?? 0) + 1;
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
  if (c.lost) parts.push(`${c.lost} lost (needs resume)`);
  if (c.offline) parts.push(`${c.offline} stopped (runner offline)`);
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

// -------------------------------------------------------------- the panel ---
/** The account chip on a worker: only when the runner CHOSE one (it has several), so a one-account machine shows nothing new. */
export function acctChip(m) {
  return m?.account_reason && m.account ? `<span class="cacct">${esc(m.account)}</span>` : '';
}

const LIMIT_FIELDS = [['maxWorkers', 'Workers normally'], ['selfMax', 'Workers without asking'], ['maxDepth', 'Levels of sub-managers'], ['budgetMinutes', 'Minutes per worker'], ['budgetUnits', 'Usage units per worker']];

/**
 * Devon's temporary approval for more workers (the manager's
 * request_more_workers, src/claude.ts WorkerApproval) in a few words, '' when
 * none or lapsed: "Up to 15 workers until 14:31 (Devon approved)".
 */
export function approvalWords(lim, now = Date.now()) {
  const a = lim?.approved;
  if (!a || !Number.isFinite(a.until) || a.until <= now) return '';
  return `Up to ${a.ceiling} workers until ${resumeClock(a.until, now)} (Devon approved)`;
}

/**
 * A project's team limits on its machine (runner op project_limits, limits1):
 * each field shows the live value, blank = the runner's config (shown as the
 * placeholder). Applied to the next worker, kept across restarts. '' when the
 * runner does not report them (older, offline).
 */
export function limitsHtml(d, lim, saved = null, now = Date.now()) {
  if (!lim) return '';
  const approved = approvalWords(lim, now);
  return `<form data-form="tlimits" data-runner="${esc(d.runner)}" data-project="${esc(d.project)}">
      <p class="cline">Team limits on this machine. Blank uses the runner's setting (shown faded). Applies to the next worker, no restart. A manager may go from "normally" up to "without asking" on its own; more needs your approval (15 or 20, for up to 24 h).</p>
      ${approved ? `<p class="cline warn"><b>${esc(approved)}</b></p>` : ''}
      <div class="ctiers">${LIMIT_FIELDS.map(([k, l]) => {
        const live = lim.live?.[k];
        const base = { ...(lim.effective || {}), ...(lim.config || {}) }[k];
        return `<label><span>${l}</span><input name="${k}" inputmode="numeric" value="${live != null ? esc(String(live)) : ''}" placeholder="${base != null ? esc(String(base)) : ''}" data-had="${live != null ? '1' : ''}" autocomplete="off"></label>`;
      }).join('')}</div>
      ${saved ? `<p class="cline ${saved.ok ? '' : 'bad'}">${esc(saved.text)}</p>` : ''}
      <button class="cnew csave" type="submit">Save limits</button>
    </form>`;
}

/** Per-project team defaults: manager mode by default, ask before deploy, the three model tiers; and the machine's team limits (`lim`). */
export function defaultsHtml(d, saved = null, lim = null, limSaved = null) {
  const m = d.models || {};
  return `<details class="cdefs"><summary>Defaults for ${esc(d.project)}</summary>
    <form data-form="tdefs" data-runner="${esc(d.runner)}" data-project="${esc(d.project)}">
      <label class="ctoggle"><input type="checkbox" name="manager_default"${d.manager_default ? ' checked' : ''}><span><b>Start new sessions as a manager</b></span></label>
      <label class="ctoggle"><input type="checkbox" name="ask_deploy"${d.ask_deploy ? ' checked' : ''}><span><b>New managers ask before deploy</b></span></label>
      <div class="ctiers">${[['light', 'Light', 'search, reading, mechanical'], ['standard', 'Standard', 'ordinary work'], ['heavy', 'Heavy', 'hard design, debugging']].map(([k, l, h]) =>
        `<label><span>${l}<s>${h}</s></span><input name="${k}" value="${esc(m[k] || '')}" autocomplete="off" spellcheck="false"></label>`).join('')}</div>
      ${saved ? `<p class="cline ${saved.ok ? '' : 'bad'}">${esc(saved.text)}</p>` : ''}
      <button class="cnew csave" type="submit">Save defaults</button>
    </form>${limitsHtml(d, lim, limSaved)}</details>`;
}

// ---------------------------------------------------------- auto-resume ---
/** "14:31", or "Fri 04:00" when it is not within the next 20 hours: in the phone's own time zone. */
export function resumeClock(ms, now = Date.now()) {
  const t = new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return ms - now > 20 * 3_600_000 ? `${new Date(ms).toLocaleDateString([], { weekday: 'short' })} ${t}` : t;
}

/** A session's auto-resume after a usage limit (SessionRow.resume_state), in a few words; '' when none. */
export function resumeWords(s, now = Date.now()) {
  if (s?.resume_state === 'scheduled' && s.resume_at) return `Usage limit · resumes at ${resumeClock(s.resume_at, now)}`;
  if (s?.resume_state === 'unknown') return 'Limit hit, reset time unknown';
  if (s?.resume_state === 'capped') return 'Limit hit · auto-resume cap reached';
  return '';
}

/** Under the chat header: when it resumes (with "Don't resume"), or why it will not by itself. */
export function resumeBannerHtml(s, now = Date.now()) {
  const w = resumeWords(s, now);
  if (!w) return '';
  const on = s.resume_state === 'scheduled';
  const why = on ? s.resume_note : (s.resume_note || 'It will not resume by itself. Send a message to continue.');
  return `<div class="cresume cline ${on ? 'warn' : 'bad'}"><span><b>${esc(on ? `Resumes at ${resumeClock(s.resume_at, now)}` : w)}</b>${on ? ' · after the usage limit resets' : ''}${why ? `<br><s>${esc(why)}</s>` : ''}</span>${on ? '<button type="button" class="hact" data-resume-cancel>Don\'t resume</button>' : ''}</div>`;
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
    ${stateOf(me) === 'lost' ? `<p class="cline warn">${esc(lostLine({ ...me, detail: me.detail ?? s.detail, last_activity: me.last_activity ?? s.last_activity }))}</p><button class="cwstop cwresume" type="button" data-resume-lost="${esc(s.id)}">Resume this worker</button>` : ''}
    ${live ? '<button class="cwstop" type="button" data-wstop>Stop this worker</button>' : ''}
  </div>`;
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
    return `<div class="cline${['failed', 'blocked'].includes(e.state) ? ' bad' : ''}">${esc(label)}${e.detail ? ` · ${esc(e.detail)}` : ''}</div>`;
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
 * One colour per meaning: amber = needs you (Devon himself), cyan = working,
 * green = done, red = fault. Slate = a worker waiting on its manager (nothing
 * for Devon to do). Grey = stopped or not started.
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
  if (st === 'asking') return 'held';
  if (st === 'working') return 'run';
  if (st === 'done' || st === 'merged') return 'ok';
  if (st === 'failed' || st === 'blocked') return 'bad';
  if (st === 'lost') return 'warn';
  return 'idle';
}

const CREW_MAX = 8;
/** With no "last looked" mark yet, finished workers count as current for this long. */
const CREW_RECENT_MS = 12 * 3_600_000;
/** "2 working · 1 asking · 3 done": short, for under the crew bar. */
export function crewWords(c) {
  const parts = [];
  if (c.working) parts.push(`${c.working} working`);
  if (c.waiting) parts.push(`${c.waiting} waiting on manager`);
  if (c.done) parts.push(`${c.done} done`);
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.stopped) parts.push(`${c.stopped} stopped`);
  if (c.lost) parts.push(`${c.lost} lost (needs resume)`);
  if (c.offline) parts.push(`${c.offline} stopped (runner offline)`);
  return parts.join(' · ');
}

/**
 * The workers that belong on the home row: everyone still running or asking,
 * plus those that finished, failed or stopped since Devon last opened the
 * project (`since`, the manager's seen_at). Managers rotate through many
 * workers; the full history lives on the team page, never on the home.
 * `since` null = everything (the team page's view).
 */
/** A stopped-but-claimed-running worker (lost session, offline runner) is current this long after its last activity; then it is history. */
export const STALE_CREW_MS = 6 * 3_600_000;
/** A failed/blocked worker stays on the row at most this long, however long ago Devon looked. */
export const FAILED_CREW_MS = 24 * 3_600_000;
/** Since when a finished worker is "current" for this manager: when Devon last opened it, else the last 12 h. */
export const crewSince = (manager, now = Date.now()) => manager?.seen_at ?? now - CREW_RECENT_MS;
export function currentCrew(members, since = null, now = Date.now()) {
  if (since == null) return members;
  return members.filter((m) => {
    const st = stateOf(m);
    const at = m.last_activity ?? m.updated ?? 0;
    if (st === 'working' || st === 'asking') return true;
    // Claims to run, cannot (session ended / runner offline): shown while recent, then it ages out by itself.
    // The runner coming back, or the session resuming, changes stateOf and clears it at once.
    if (st === 'offline' || claimedDead(m)) return now - at < STALE_CREW_MS;
    if (st === 'stopped' || st === 'lost') return false;
    if (st === 'failed' || st === 'blocked') return at > since && now - at < FAILED_CREW_MS;
    return at > since;   // done, merged: only if new since he looked
  });
}

/** One segment per worker, in the order they started; past CREW_MAX the rest are counted. */
export function crewBarHtml(members) {
  if (!members.length) return '';
  // What matters first (asking, working, failed, done), so a capped bar never hides live work behind finished work.
  const rank = { wait: 0, held: 0, run: 1, warn: 2, bad: 2, ok: 3, idle: 4 };
  const ms = [...members].sort((a, b) => (rank[toneOf(a)] ?? 5) - (rank[toneOf(b)] ?? 5) || (a.created_at ?? 0) - (b.created_at ?? 0));
  const shown = ms.slice(0, CREW_MAX);
  const segs = shown.map((m) => `<i class="${toneOf(m)}" title="${esc(`${m.title}: ${(STATE[stateOf(m)] || [stateOf(m)])[0]}`)}"></i>`).join('');
  const more = ms.length > shown.length ? `<em>+${ms.length - shown.length}</em>` : '';
  return `<span class="pcrew" role="img" aria-label="${esc(crewWords(summarize(members)))}">${segs}${more}<span>${esc(crewWords(summarize(members)))}</span></span>`;
}

// ============================================================== faults ====
/** The runner's billing-guard codes (runner/src/safety.mjs, session.mjs, runner.mjs). Every other fault is something else. */
export const BILLING_FAULTS = new Set(['api_key_in_use', 'wrong_credential', 'third_party_provider', 'overage_in_use', 'account_mismatch', 'billing_guard', 'billing']);
/** The start faults (no billing involved): Claude Code never got going. */
export const START_FAULTS = new Set(['preflight_failed', 'preflight_unreadable', 'not_init', 'permission_mode_mismatch', 'worktree_missing']);

/** Start faults casa takes a new message for (src/claude-fault.ts: raised before anything reaches the model). */
export const RETRY_FAULTS = new Set(['preflight_failed', 'preflight_unreadable', 'worktree_missing']);

/** What a session fault actually was, from casa's "code: detail": {kind, title, text, raw, retry}. */
export function faultInfo(fault) {
  const raw = String(fault ?? '');
  const code = raw.split(':', 1)[0];
  if (BILLING_FAULTS.has(code)) return { kind: 'billing', title: 'Stopped by the billing guard', text: '', raw, retry: false };
  const retry = RETRY_FAULTS.has(code);
  // runner/src/session.mjs launchFailure words it this way.
  const dir = code === 'preflight_failed' && raw.match(/working directory missing: (.+?) does not exist, so Claude Code/)?.[1];
  if (dir) return { kind: 'folder', title: 'Folder not found', text: `${dir} was not found on that PC. Reconnect it, then send your message again.`, raw, retry };
  if (START_FAULTS.has(code)) return { kind: 'start', title: 'Couldn\u2019t start', text: `Claude Code could not start this session. ${retry ? 'Send your message again to retry.' : 'Start a new one.'}`, raw, retry };
  return { kind: 'stopped', title: 'Session stopped', text: '', raw, retry };
}

/** The fault box (session header and transcript). Billing and unknown faults show the raw text; start faults fold it away. */
export function faultHtml(fault, { worker = false } = {}) {
  const f = faultInfo(fault);
  // Nobody types into a worker: its box gives no "send your message" advice.
  if (worker && f.text) f.text = f.kind === 'folder' ? f.text.replace(/ Reconnect it.*$/, '') : 'Claude Code could not start this session.';
  const raw = f.raw ? `<p>${esc(f.raw)}</p>` : '';
  const body = f.text ? `<p>${esc(f.text)}</p>${raw && `<details><summary>Technical details</summary>${raw}</details>`}` : raw;
  return `<div class="cfault"><b>${esc(f.title)}</b>${body}</div>`;
}

/**
 * What the project is doing right now, as [text, tone]. Order = what matters
 * to Devon: a question, a fault, workers running, a finished team, ready.
 * `manager.activity` (a latest line from the runner) wins over the guess.
 */
/**
 * A manager whose OWN turn has ended while its workers still run: "Idle · 2
 * workers running", never "Working" (2026-12-02: managers end their turn
 * after delegating and are woken by reports, so this is the normal state).
 * null when the manager itself is busy, or nothing is running.
 */
export function idleCrewLine(manager, members = [], machine = '') {
  if (!manager || manager.role !== 'manager' || manager.parent_id) return null;
  if (['running', 'starting', 'waiting'].includes(manager.status)) return null;
  const n = members.filter((m) => stateOf(m) === 'working').length;
  if (n) return `Idle · ${n} worker${n === 1 ? '' : 's'} running`;
  return null;
}

/**
 * Workers whose last report says they run but whose session ended or whose
 * runner is offline: the honest line for a manager that is itself idle. null
 * when there are none. `machine` = the runner's name ("Work PC").
 */
export function staleCrewLine(manager, members = [], machine = '') {
  if (!manager || manager.role !== 'manager' || manager.parent_id) return null;
  if (['running', 'starting', 'waiting'].includes(manager.status)) return null;
  const off = members.filter((m) => stateOf(m) === 'offline').length;
  const w = (n) => `${n} worker${n === 1 ? '' : 's'}`;
  if (off) return `Idle · ${machine || 'runner'} offline, ${w(off)} stopped`;
  const lost = members.filter((m) => stateOf(m) === 'lost').length;
  return lost ? `Idle · ${w(lost)} lost (needs resume)` : null;
}

export function activityLine(manager, members = [], machine = '', { notify = false } = {}) {
  const c = summarize(members);
  const live = members.filter((m) => stateOf(m) === 'working');
  if (manager.pending > 0) return [manager.pending === 1 ? 'Needs your answer' : `${manager.pending} need your answer`, 'wait'];
  if (manager.status === 'fault') return [faultInfo(manager.fault).title, 'bad'];
  if (manager.resume_state) return [resumeWords(manager), manager.resume_state === 'scheduled' ? '' : 'bad'];
  if (notify) return ['Asked you to do something', 'wait'];
  if (manager.activity) return [String(manager.activity), live.length || ['running', 'starting'].includes(manager.status) ? 'run' : ''];
  const stale = !live.length && staleCrewLine(manager, members, machine);
  if (stale) return [stale, 'warn'];   // calm amber: a stopped session or an offline machine is not a failure
  if (c.failed) return [`${c.failed} worker${c.failed === 1 ? '' : 's'} failed`, 'bad'];
  // Between a worker and its manager: neutral, never amber (Devon has nothing to do).
  if (c.waiting) return [`${c.waiting} worker${c.waiting === 1 ? '' : 's'} waiting on the manager`, 'held'];
  const idle = idleCrewLine(manager, members);
  if (idle) return [idle, 'run'];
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
export function projectRowHtml({ manager, members = [] }, { where = '', when = '', suffix = '', account = '', machine = '', notify = false, now = Date.now() } = {}) {
  const name = manager.title || manager.project || 'Project';
  // Only the current crew: the row must not grow with every worker a project ever ran.
  const crew = currentCrew(members, crewSince(manager, now), now);
  const [line, tone] = activityLine(manager, crew, machine, { notify });
  // Its workers run, but the manager itself is idle: the line says so, the badge does not claim "Working".
  const working = tone === 'run' && !idleCrewLine(manager, crew);
  const state = tone === 'wait' ? 'Needs you' : tone === 'bad' ? (manager.resume_state ? 'Limit' : 'Fault') : working ? 'Working' : '';
  const dot = tone || 'idle';
  return `<button class="prow ${tone}" type="button" data-sid="${esc(manager.id)}" style="--h:${hueOf(manager.project || name)}">
    <span class="ptile" aria-hidden="true">${esc(letterOf(name))}</span>
    <span class="pname"><b>${esc(name)}</b>${suffix ? `<s>${esc(suffix)}</s>` : ''}</span>
    <span class="pst"><i class="pdot ${dot}"></i>${esc(state || when)}</span>
    <span class="pln"><em class="${tone}">${esc(line)}</em>${where ? ` · ${esc(where)}` : ''}${account ? ` · ${esc(account)}` : ''}</span>
    ${crewBarHtml(crew)}
  </button>`;
}

// ============================================================= team strip ===
/** Working first, then asking, failed, done, stopped. */
const ORDER = { run: 0, wait: 1, held: 1, warn: 2, bad: 2, ok: 3, idle: 4 };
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
  if (m.resume_state) return resumeWords(m, now);
  if (stateOf(m) === 'lost') return lostLine(m, now);
  if (m.latest) return String(m.latest).split('\n')[0].slice(0, 160);
  const sum = m.report?.summary;
  if (sum) return String(sum).split('\n').find((l) => l.trim())?.slice(0, 160) || '';
  const st = stateOf(m);
  if (st === 'working' && m.last_activity) return `Active ${ago(m.last_activity, now)}`;
  if (st === 'asking') return 'Waiting for the manager to answer';
  if (m.last_activity) return `${(STATE[st] || [st])[0]} ${ago(m.last_activity, now)}`;
  return '';
}

/** A lost worker's line: when it last did anything, and why it is lost (the runner's reason). */
export function lostLine(m, now = Date.now()) {
  const d = String(m.detail ?? '');
  // The runner's detail is "<what happened>; not resumed: <why>": the why is what Devon needs, so it leads.
  const not = d.split('; not resumed: ')[1];
  const why = /needs your decision/.test(not ?? '') ? 'over 24 h: needs a decision'
    : not ? `not resumed: ${not.replace(/^its /, '')}`
      : d || 'the runner restarted while it was working';
  return `${why.charAt(0).toUpperCase()}${why.slice(1, 220)} · last active ${m.last_activity ? ago(m.last_activity, now) : 'unknown'}`;
}

/**
 * Lost workers have their own group (Notivelo, 2026-12-09: 21 of them sat
 * under WORKING as "Active 1 day 22 h ago"): never counted as working, each
 * with its reason and a Resume (runner feature lost1; its manager is told).
 */
const GROUPS = [['working', 'Working', ['run', 'held']], ['lost', 'Lost: needs resume', ['warn']], ['done', 'Done', ['ok']], ['stopped', 'Stopped', ['bad', 'idle']]];

/** `#claude/<id>/team`: every worker, grouped Working / Lost / Done / Stopped, each with its latest line. */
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
      const word = ['asking', 'failed', 'blocked', 'offline', 'rotated'].includes(st) ? `<span class="tw ${tone}">${esc(STATE[st][0])}</span>` : '';
      const row = `<button class="tw-row ${tone}${m.id === self ? ' self' : ''}" type="button" data-sid="${esc(m.id)}"><i class="pdot ${tone}"></i><span class="tw-b"><b>${esc(m.title)}</b>${word}</span><span class="tw-l">${esc(workerLine(m, now))}</span></button>`;
      return st === 'lost' ? `<div class="tw-lost">${row}<button class="tw-resume" type="button" data-resume-lost="${esc(m.id)}">Resume</button></div>` : row;
    }).join('')}</section>`;
  }).join('');
  return `${head}${root && root.id !== self ? `<button class="tw-row mgr" type="button" data-sid="${esc(root.id)}"><span class="tw-b"><b>${esc(root.title)}</b><span class="tw idle">Manager</span></span></button>` : ''}${groups}`;
}
