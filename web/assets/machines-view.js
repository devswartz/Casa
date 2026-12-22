/*
 * The Usage page's "Machines" section: what the header's machine popover used
 * to hold, in plain words. One card per machine: is it online, which accounts
 * it runs, where its NEW workers go, its projects, its runner's commit against
 * casa's build with an Update button (runner/src/update.mjs), and a fault only
 * when there is one. Pure functions from the overview to HTML.
 */
import { esc } from './parts.js?v=126';
import { paceWords } from './usage-view.js?v=126';
import { accountLabel, ago, asleep, lastError, machineName, multiAccount, runnerState, wakeButtonHtml, wakeNote, wakeResultHtml, workerAccountHtml } from './claude-view.js?v=126';
import { resumeClock } from './team-view.js?v=126';

const STATE = { on: 'Online', off: 'Offline', bad: 'Needs a look', asleep: 'Asleep', degraded: 'Degraded: memory pressure' };
const MAX_PROJECTS = 8;
/**
 * A project's chip note: Devon's temporary approval ("12 workers until 14:31"),
 * else its live worker cap ("8 workers") when it differs from the runner's; null when neither.
 */
const capOf = (r, name, now = Date.now()) => {
  const l = (r.project_limits || []).find((x) => x.name === name);
  if (!l) return null;
  const a = l.approved;
  if (a && Number.isFinite(a.until) && a.until > now) return `${plural(a.ceiling, 'worker')} until ${resumeClock(a.until, now)}`;
  return Number.isFinite(l.live?.maxWorkers) ? plural(l.live.maxWorkers, 'worker') : null;
};
const LIVE = new Set(['starting', 'running', 'waiting', 'idle']);
const MID_TURN = new Set(['starting', 'running', 'waiting']);
const short = (c) => (c ? String(c).slice(0, 7) : '');
const code = (c) => `<code>${esc(short(c))}</code>`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The runner's checkout against casa's build (src/build-info.ts codeStatus). HTML. */
export function codeWords(r, ov) {
  const cs = r.code_status || {};
  const head = ov?.head?.commit || cs.head;
  switch (cs.state) {
    case 'current': return 'up to date';
    case 'behind': return `${plural(cs.behind, 'commit')} behind ${code(head)}`;
    case 'ahead': return `newer than casa's build ${code(head)}`;
    case 'far': return `more than ${plural(cs.known, 'commit')} behind ${code(head)}`;
    case 'off_main': return `not on main (casa's build is ${code(head)})`;
    case 'no_head': return 'casa does not know main\'s head (built without build info)';
    default: return 'this runner does not report its commit';
  }
}

/** The sessions casa believes are live on this runner, for the confirm. */
export function liveOn(r, ov) {
  return (ov?.sessions || []).filter((x) => x.runner === r.id && LIVE.has(x.status)).map((x) => ({ sid: x.id, title: x.title || null, status: x.status, role: x.parent_id ? 'worker' : x.role === 'manager' ? 'manager' : 'session' }));
}

/**
 * The Update confirm. `live` defaults to what casa knows; after a 409 it is
 * the runner's own list. Any live session makes it "Update anyway" (force).
 */
export function updateConfirm(r, ov, live = liveOn(r, ov)) {
  const name = machineName(r, ov);
  const from = r.code?.short || short(r.code?.commit) || 'its current commit';
  const head = ov?.head?.short;
  let body = `${name}'s runner moves from ${from} to origin/main${head ? ` (casa's build is ${head})` : ''}, reinstalls, checks the new code loads, and restarts. If any step fails it rolls back and stays on ${from}.`;
  if (live.length) {
    const names = live.slice(0, 6).map((l) => `${l.title || String(l.sid).slice(0, 8)}${l.role === 'worker' ? ' (worker)' : l.role === 'manager' ? ' (manager)' : ''}`);
    body += ` Live there now: ${names.join(', ')}${live.length > 6 ? ` and ${live.length - 6} more` : ''}. Updating ends ${live.length === 1 ? 'it' : 'them'}; resume afterwards.`;
    const mid = live.filter((l) => MID_TURN.has(l.status)).length;
    if (mid) body += ` ${mid === 1 ? 'One is' : `${mid} are`} mid-turn: the update waits for ${mid === 1 ? 'it' : 'each'} to finish (never interrupted), and messages to this machine are held until it is back.`;
  }
  return { title: `Update ${name}?`, body, yes: live.length ? 'Update anyway' : 'Update', force: live.length > 0 };
}

/** The latest update's progress or result. '' when there has been none. */
export function updateStateHtml(u, now = Date.now()) {
  if (!u) return '';
  const last = u.steps?.at(-1);
  const dr = u.state === 'running' && u.draining?.sessions?.length ? u.draining : null;
  if (dr) {
    const names = dr.sessions.slice(0, 3).map((s) => s.title || String(s.sid).slice(0, 8)).join(', ') + (dr.sessions.length > 3 ? ` and ${dr.sessions.length - 3} more` : '');
    return `<p class="mupd ${dr.overdue ? 'merr' : 'run'}">Draining: waiting for ${esc(names)}${dr.since ? ` · ${esc(ago(dr.since, now).replace(/ ago$/, ''))}` : ''}${dr.overdue ? ' (past the limit; not interrupting)' : ''}</p>`;
  }
  if (u.state === 'running') return `<p class="mupd run">Updating… ${esc(last?.text || '')}</p>`;
  if (u.state === 'restarting') return `<p class="mupd run">Updated ${code(u.from)} → ${code(u.to)}; restarting…</p>`;
  if (u.state === 'done') {
    return u.to && u.from && u.to !== u.from
      ? `<p class="mupd ok">Updated ${code(u.from)} → ${code(u.to)}${u.commits ? ` (${plural(u.commits, 'commit')})` : ''} · ${esc(ago(u.ended, now))}</p>`
      : `<p class="mupd ok">Already up to date · ${esc(ago(u.ended, now))}</p>`;
  }
  const still = u.rolled_back === false && u.from && u.to === u.from
    ? `Rollback failed: the checkout needs a hand before its next restart. It is still running ${code(u.from)}.`
    : `Still on ${code(u.from)}.`;
  return `<p class="mupd merr">Update failed: ${esc(String(u.error || 'unknown error').split('\n')[0].slice(0, 300))} ${still}</p>`;
}

/**
 * A runner's drain (op drain, runner/src/runner.mjs setDrain): the words, and
 * Cancel with its confirm INLINE in the card (`ask`: this card's Cancel was
 * tapped; window.confirm returns false silently in the iOS web view). A
 * drain whose update was refused says so. '' when there is none.
 */
export function drainHtml(r, ask = false, now = Date.now()) {
  const d = r?.online ? r.drain : null;
  if (!d) return '';
  if (!d.on) return d.error ? `<p class="mupd merr">Update when idle stopped: the update was refused: ${esc(String(d.error).split('\n')[0].slice(0, 300))}</p>` : '';
  const n = Number(d.waiting) || 0;
  const turns = n ? `waiting for ${plural(n, 'session')} to finish a turn` : 'no turn is running';
  const words = d.update ? `Draining: ${turns}; will update then.` : `Draining: no new sessions here; ${n ? `${plural(n, 'session')} still mid-turn` : 'nothing is mid-turn'}.`;
  const names = (d.sessions || []).slice(0, 3).map((s) => s.title || String(s.sid).slice(0, 8));
  const who = names.length ? ` <s>${esc(names.join(', '))}${n > names.length ? ` and ${n - names.length} more` : ''}</s>` : '';
  const since = d.since ? ` · ${esc(ago(d.since, now).replace(/ ago$/, ''))}` : '';
  const act = ask
    ? `<span class="mask">Stop draining? New sessions can start here again${d.update ? ' and no update happens' : ''}. <button type="button" class="mupdbtn" data-rdrain-stop="${esc(r.id)}">Stop draining</button><button type="button" class="mupdbtn" data-rdrain-keep="${esc(r.id)}">Keep draining</button></span>`
    : `<button type="button" class="mupdbtn" data-rdrain-cancel="${esc(r.id)}">Cancel</button>`;
  return `<p class="mupd run mdrain">${esc(words)}${who}${since} ${act}</p>`;
}

/** A clock time, 24-hour ("14:05"), in this device's time zone. */
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * A runner's pause then update (op pause, runner/src/runner.mjs setPause):
 * "Pausing: N sessions finishing, update at HH:MM at the latest", and Cancel
 * with its confirm INLINE in the card (`ask`). A pause whose update was
 * refused says so. '' when there is none.
 */
export function pauseHtml(r, ask = false, now = Date.now()) {
  const d = r?.online ? r.pause : null;
  if (!d) return '';
  if (!d.on) return d.error ? `<p class="mupd merr">Update when idle stopped: the update was refused: ${esc(String(d.error).split('\n')[0].slice(0, 300))}</p>` : '';
  const n = Number(d.waiting) || 0;
  const at = Number.isFinite(d.deadline) ? hhmm(d.deadline) : null;
  const words = `Pausing: ${n ? `${plural(n, 'session')} finishing` : 'no turn is running'}, update at ${at ?? 'the deadline'} at the latest.`;
  const names = (d.sessions || []).slice(0, 3).map((x) => x.title || String(x.sid).slice(0, 8));
  const who = names.length ? ` <s>${esc(names.join(', '))}${n > names.length ? ` and ${n - names.length} more` : ''}</s>` : '';
  const since = d.since ? ` · ${esc(ago(d.since, now).replace(/ ago$/, ''))}` : '';
  const act = ask
    ? `<span class="mask">Stop the pause? No update happens; sessions told to stop are told to carry on. <button type="button" class="mupdbtn" data-rpause-stop="${esc(r.id)}">Stop pause</button><button type="button" class="mupdbtn" data-rpause-keep="${esc(r.id)}">Keep pausing</button></span>`
    : `<button type="button" class="mupdbtn" data-rpause-cancel="${esc(r.id)}">Cancel</button>`;
  return `<p class="mupd run mdrain">${esc(words)}${who}${since} ${act}</p>`;
}

/**
 * The Runner row: commit, how it compares, Update, and Update when idle:
 * pause then update (pause1), with the strict drain beside it as "Drain
 * (strict)"; a runner without pause1 gets the drain as Update when idle.
 * `ui.drainAsk` / `ui.pauseAsk`: the runner whose Cancel is being confirmed.
 */
export function runnerCodeHtml(r, ov, now = Date.now(), ui = {}) {
  const c = r.code;
  const busy = r.update && (r.update.state === 'running' || r.update.state === 'restarting');
  const can = r.online && (r.features || []).includes('update1');
  const draining = !!(r.online && (r.drain?.on || r.pause?.on));
  const flags = c?.commit ? [c.dirty ? 'modified' : '', c.branch && c.branch !== 'main' ? `on ${c.branch}` : ''].filter(Boolean) : [];
  const btn = can ? `<button type="button" class="mupdbtn" data-rupdate="${esc(r.id)}"${busy ? ' disabled' : ''}>${busy ? 'Updating…' : 'Update'}</button>` : '';
  // A machine that is never idle all at once: refuse new work, let turns finish, update at the first idle moment.
  const f = r.features || [];
  const quiet = can && !busy && !draining;
  const idle = !quiet ? ''
    : f.includes('pause1')
      ? `<button type="button" class="mupdbtn" data-rpause="${esc(r.id)}">Update when idle</button>${f.includes('drain1') ? `<button type="button" class="mupdbtn" data-rdrain="${esc(r.id)}">Drain (strict)</button>` : ''}`
      : f.includes('drain1') ? `<button type="button" class="mupdbtn" data-rdrain="${esc(r.id)}">Update when idle</button>` : '';
  const hand = r.online && !can ? '<p>This runner predates remote update; update it once by hand (runner/windows/BOOTSTRAP.md on Windows).</p>' : '';
  return `<dt>Runner</dt><dd class="mcode">${c?.commit ? `${code(c.commit)} · ` : ''}${codeWords(r, ov)}${flags.length ? ` <s>${esc(flags.join(' · '))}</s>` : ''}${btn}${idle}${drainHtml(r, ui.drainAsk === r.id, now)}${pauseHtml(r, ui.pauseAsk === r.id, now)}${updateStateHtml(r.update, now)}${hand}</dd>`;
}

/** The "Update when idle" confirm for pause then update (a sheet, not window.confirm). */
export function pauseConfirm(r, ov, live = liveOn(r, ov), minutes = 10) {
  const name = machineName(r, ov);
  const mid = live.filter((l) => MID_TURN.has(l.status)).length;
  const body = `Every session mid-turn on ${name} is asked to commit its work, note where it is and end its turn at a safe point. Nothing is refused meanwhile: new sessions, workers and messages still go in. `
    + `The runner updates to origin/main the first moment no session is mid-turn, or in ${minutes} min at the latest: anything still running then is stopped at a safe point and resumed automatically after the restart. `
    + `${mid ? `${mid === 1 ? 'One session is' : `${mid} sessions are`} mid-turn now. ` : 'Nothing is mid-turn now, so it updates straight away. '}`
    + 'Cancel any time from this card.';
  return { title: `Update ${name} when idle?`, body, yes: 'Update when idle', minutes };
}

/** The strict "Drain" confirm (a sheet, not window.confirm). With pause1 it is "Drain (strict)"; without, it is Update when idle. */
export function drainConfirm(r, ov, live = liveOn(r, ov)) {
  const name = machineName(r, ov);
  const mid = live.filter((l) => MID_TURN.has(l.status)).length;
  const body = `${name} stops taking new sessions and new workers now; messages to sessions already there still go through, so running turns finish. `
    + `The first moment no session is mid-turn, its runner updates to origin/main (idle sessions are closed; resume them afterwards) and restarts. `
    + `${mid ? `${mid === 1 ? 'One session is' : `${mid} sessions are`} mid-turn now. ` : 'Nothing is mid-turn now, so it updates straight away. '}`
    + 'Cancel any time from this card; a restart of the runner also ends it.';
  const strict = (r.features || []).includes('pause1');
  return { title: strict ? `Drain ${name}, then update?` : `Update ${name} when idle?`, body, yes: strict ? 'Drain (strict)' : 'Update when idle' };
}

/** "3.2 GB" (one decimal under 100 GB; small amounts in MB), as the runner says it (runner/src/hygiene.mjs fmtGB). */
export function gb(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 0.1 * 1024 ** 3) return `${Math.round(b / 1024 ** 2)} MB`;
  const g = b / 1024 ** 3;
  return `${g >= 100 ? Math.round(g) : g.toFixed(1)} GB`;
}

/**
 * The Disk row (disk1, runner/src/hygiene.mjs): free space on the volumes
 * holding the runner's worktrees and data, with a warning when low (new
 * sessions and workers refused) or unmeasured; worker worktrees per project;
 * the janitor's last pass. '' when the runner does not report it.
 */
export function diskHtml(r, now = Date.now()) {
  const d = r?.online ? r.disk : null;
  const w = r?.worktrees;
  if (!d && !w) return '';
  const parts = [];
  for (const v of d?.volumes || []) {
    if (v.free == null) { parts.push(`<p class="merr">Disk not measured on ${esc(v.volume)}: ${esc(String(v.error || 'unknown error').slice(0, 200))}</p>`); continue; }
    const bad = v.state === 'low' || v.state === 'critical';
    const words = `free ${gb(v.free)} on ${v.volume}${v.total ? ` of ${gb(v.total)}` : ''}${v.need ? ` · needs ${gb(v.need)}` : ''}`;
    parts.push(bad
      ? `<p class="merr mdisk ${esc(v.state)}">${esc(words)} · ${v.state === 'critical' ? 'CRITICAL' : 'low'}: new sessions and workers are refused until there is room</p>`
      : `<p class="mdisk">${esc(words)}</p>`);
  }
  if (d?.warning && !(d.volumes || []).some((v) => v.free == null)) parts.push(`<p class="merr">${esc(d.warning)}</p>`);
  if (w) {
    const list = (w.projects || []).filter((p) => p.worktrees > 0);
    const top = list.slice(0, 6).map((p) => `${p.project} ${p.worktrees} · ${gb(p.bytes)}`).join(', ');
    parts.push(`<p>Worktrees: ${list.length ? `${esc(gb(w.bytes))} (${esc(top)}${list.length > 6 ? `, +${list.length - 6} more` : ''})` : w.at ? 'none' : 'not measured yet'}${w.at ? ` · ${esc(ago(w.at, now))}` : ''}</p>`);
    const l = w.last;
    const mode = w.mode === 'off' ? 'Janitor off' : w.mode === 'dry' ? 'Janitor (dry run)' : 'Janitor';
    if (w.running) parts.push(`<p class="mupd run">${esc(mode)}: running…</p>`);
    else if (l) {
      const did = l.dry ? `would free ${gb(l.would)}` : `released ${l.removed}, cleaned ${l.cleaned}, freed ${gb(l.freed)}`;
      parts.push(`<p${l.errors?.length ? ' class="merr"' : ''}>${esc(mode)}${l.aggressive ? ' (disk low)' : ''}: ${esc(did)} · ${esc(ago(l.at, now))}${l.errors?.length ? `; ${esc(plural(l.errors.length, 'error'))}: ${esc(l.errors[0].slice(0, 160))}` : ''}</p>`);
    } else if (w.mode === 'off') parts.push(`<p>${esc(mode)}</p>`);
  }
  const warn = d && (d.state !== 'ok');
  return `<dt>Disk</dt><dd class="mdiskrow${warn ? ' merr' : ''}">${parts.join('')}</dd>`;
}

/**
 * The Load row (runner/src/load.mjs, src/heavy.mjs): CPU percent and load,
 * node processes, heavy runs in their slots and who holds them; a warning
 * once the CPU has stayed above 85% for 5 minutes. '' when the runner does
 * not report it (older, or offline).
 */
export function loadHtml(r, now = Date.now()) {
  const l = r?.online ? r.load : null;
  if (!l) return '';
  // A number is shown, or why there is none: 'measuring…' only in the first minute of a reading, else 'unavailable: <reason>'.
  const er = l.errors || {};
  const stale = l.at != null && now - l.at > 3 * 60_000;
  const fresh = l.at == null || now - l.at < 60_000;
  const none = (key, label) => (er[key] ? `${label} unavailable: ${er[key]}` : stale ? `${label} unavailable: no fresh reading (runner last measured ${ago(l.at, now)})` : fresh ? `${label} measuring…` : `${label} unavailable: no reading`);
  const cpu = [];
  cpu.push(l.cpu != null && !stale ? `CPU ${l.cpu}%` : none('cpu', 'CPU'));
  if (l.noLoadAvg) cpu.push(`load —${l.cores ? ` (${l.cores} cores)` : ''}`);
  else if (l.load1 != null && !stale) cpu.push(`load ${l.load1}${l.cores ? ` on ${l.cores} cores` : ''}`);
  else cpu.push(none('load1', 'load'));
  cpu.push(l.nodeProcs != null && !stale ? `${l.nodeProcs} node ${l.nodeProcs === 1 ? 'process' : 'processes'}` : none('nodeProcs', 'node processes'));
  const parts = [];
  if (l.hot) parts.push(`<p class="merr">CPU above 85% for ${esc(l.hotSince ? ago(l.hotSince, now).replace(/ ago$/, '') : '5 min')}${cpu.length ? ` · ${esc(cpu.join(' · '))}` : ''}</p>`);
  else parts.push(`<p${stale || Object.keys(er).length ? ' class="merr"' : ''}>${esc(cpu.join(' · '))}</p>`);
  const h = l.heavy;
  if (h) {
    const runs = (h.runs || []).map((x) => `${x.owner}: ${x.what}${x.background ? ' (background)' : ''}`).join(', ');
    parts.push(`<p>Heavy runs: ${h.used} of ${h.slots} ${h.slots === 1 ? 'slot' : 'slots'}${runs ? ` (${esc(runs)})` : ''}</p>`);
  }
  if (l.priority && l.priority !== 'belownormal') parts.push(`<p>Workers run at ${esc(l.priority === 'low' ? 'low' : 'normal')} priority</p>`);
  return `<dt>Load</dt><dd class="mloadrow${l.hot ? ' merr' : ''}">${parts.join('')}</dd>`;
}

const memGB = (b) => (b == null ? '?' : b >= 1024 ** 3 ? `${Math.round((b / 1024 ** 3) * 10) / 10} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const capWords = (c) => (c ? `${c.high ? `High ${memGB(c.high)} / ` : ''}Max ${memGB(c.max)}` : '?');

/**
 * The Memory row (runner/src/memcap.mjs): each session's and job's cap, or
 * plainly "not memory-capped" and why (Windows, macOS, no systemd --user);
 * memory pressure; capped jobs running; recent cap kills. '' when the runner
 * does not report it (older, or offline).
 */
export function memoryHtml(r, now = Date.now()) {
  const m = r?.online ? r.load?.memory : null;
  if (!m) return '';
  const parts = [];
  const p = m.pressure || {};
  const avail = [p.availPct != null ? `${p.availPct}% available` : '', p.psiFull != null ? `stalled ${p.psiFull}%` : ''].filter(Boolean).join(' · ');
  if (p.state === 'pressure') parts.push(`<p class="merr">Memory pressure${p.since ? ` for ${esc(ago(p.since, now).replace(/ ago$/, ''))}` : ''}${avail ? `: ${esc(avail)}` : ''}</p>`);
  else if (avail) parts.push(`<p>${esc(avail)}</p>`);
  if (!m.capped) parts.push(`<p class="merr">Not memory-capped: ${esc(m.why || 'unknown reason')}</p>`);
  else if (m.caps) parts.push(`<p>Caps: workers ${esc(capWords(m.caps.worker))} · managers ${esc(capWords(m.caps.manager))} · jobs ${esc(capWords(m.caps.job))} · no swap</p>`);
  const jobs = (m.jobs || []).map((j) => `${j.owner}: ${j.what}`).join(', ');
  if (jobs) parts.push(`<p>Capped jobs: ${esc(jobs)}</p>`);
  for (const k of (m.kills || []).slice(-3).reverse()) parts.push(`<p class="merr">${esc(k.owner ? `${k.owner}: ` : '')}${esc(k.text)}${k.at ? ` · ${esc(ago(k.at, now))}` : ''}</p>`);
  const warn = p.state === 'pressure' || !m.capped;
  return `<dt>Memory</dt><dd class="mmemrow${warn ? ' merr' : ''}">${parts.join('')}</dd>`;
}

/** The one-line meaning of a machine's worker routing. */
export function routingWords(r) {
  if (!multiAccount(r)) return '';
  const pin = r.worker_account && r.worker_account !== 'auto' ? r.worker_account : null;
  if (pin) return `Every new session runs on ${accountLabel(pin)} (pinned).`;
  // The runner's use-it-or-lose-it policy (runner/src/accounts.mjs decide; Devon, 2026-12-09).
  return (r.accounts || []).some((a) => a.name === 'work')
    ? 'Each new session runs on the account whose unused week must be used fastest before its own reset (use it or lose it); the other is conserved. Work is favoured while its short-term window is nearly empty, and neither is used past its ceilings. There is no default.'
    : 'Each new session runs on the account whose unused week must be used fastest before its own reset. There is no default.';
}

/**
 * What the router sees now, read-only: the demand level and each account's
 * pace for its week ("Demand now: light · Work ahead of its week · Personal
 * behind its week"). '' when the runner does not say (older, offline, pinned).
 */
export function demandWords(r) {
  const g = r?.routing;
  if (!g || !multiAccount(r)) return '';
  const parts = [];
  if (g.level) parts.push(`Demand now: ${g.level}`);
  for (const a of g.accounts || []) { const w = paceWords(a.word); if (w) parts.push(`${accountLabel(a.name)} ${w}`); }
  return parts.join(' · ');
}

export function machineCardHtml(r, ov, ext = {}, now = Date.now(), ui = {}) {
  const st = runnerState(r, ov);
  const since = r.online ? (r.degraded ? 'memory pressure' : '') : r.last_seen ? `last seen ${ago(r.last_seen, now)}` : 'not seen yet';
  const accts = r.accounts || [];
  const err = lastError(r, ov, ext, now);
  const projs = (r.projects || []).map((p) => p.name);
  const shown = projs.slice(0, MAX_PROJECTS);
  // A runner gone quiet under memory pressure is "Degraded: memory pressure", not "Offline".
  const word = st === 'off' && r.degraded ? 'degraded' : st === 'off' && asleep(r) ? 'asleep' : st;
  return `<section class="mcard ${word === 'degraded' ? 'bad' : st}">
    <h4><i></i><b>${esc(machineName(r, ov))}</b><s>${esc(STATE[word])}${since ? ` · ${esc(since)}` : ''}</s>${wakeButtonHtml(r)}</h4>
    ${wakeResultHtml(r, now)}${wakeNote(r)}
    <dl>
      <dt>${accts.length > 1 ? 'Accounts' : 'Account'}</dt><dd>${accts.map((a) => `${esc(accountLabel(a.name))}${a.token_state === 'missing' ? ' <s>no token on this PC</s>' : ''}`).join(' · ')}</dd>
      ${multiAccount(r) ? `<dt>New sessions</dt><dd>${workerAccountHtml(r)}<p>${esc(routingWords(r))}</p>${demandWords(r) ? `<p class="mdemand">${esc(demandWords(r))}</p>` : ''}${r.forecast?.warn && r.forecast.text ? `<p class="mdemand mforecast">Usage forecast: ${esc(r.forecast.text)}</p>` : ''}</dd>` : ''}
      ${projs.length ? `<dt>Projects</dt><dd class="mchips">${shown.map((n) => `<span>${esc(n)}${capOf(r, n, now) != null ? ` <s>· ${esc(capOf(r, n, now))}</s>` : ''}</span>`).join('')}${projs.length > shown.length ? `<span class="more">+${projs.length - shown.length}</span>` : ''}</dd>` : ''}
      ${loadHtml(r, now)}
      ${memoryHtml(r, now)}
      ${diskHtml(r, now)}
      ${runnerCodeHtml(r, ov, now, ui)}
      ${err ? `<dt>Problem</dt><dd class="merr">${esc(err)}</dd>` : ''}
    </dl></section>`;
}

/** The whole section. Empty when no runner is configured. */
export function machinesSectionHtml(ov, ext = {}, now = Date.now(), ui = {}) {
  const rs = ov?.runners || [];
  if (!rs.length) return '';
  const bad = (ov?.wake_problems || []).map((x) => `<p class="mupd merr">CASA_CLAUDE_WAKE: ${esc(x)}</p>`).join('');
  return `<h2 class="msec">Machines</h2>${bad}<div class="mgrid">${rs.map((r) => machineCardHtml(r, ov, ext, now, ui)).join('')}</div>`;
}
