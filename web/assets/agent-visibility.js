/*
 * "Hide agents that report to a manager" (Devon, 2026-12-10). A view
 * setting: it only changes what the Claude home draws; nothing is archived or
 * stopped. Saved per USER on the server (GET/PUT /api/v1/claude/view-prefs),
 * with localStorage as this device's copy so the first paint is right. ON
 * unless chosen otherwise: it shipped per device and OFF, and Devon, looking
 * on a device where it had never been turned on, saw every agent still there.
 *
 * What it hides: the workers / sub-managers under a manager, from its row's
 * crew bar, its activity line and its counts. They fold into one "N agents"
 * button on the manager's row that opens a peek list.
 * Also a manager whose PROJECT reports to another project (its lead, e.g.
 * "Suite Files" -> "Suite"; src/claude-groups.ts): each project has its own
 * top-level manager, so without the lead nothing said they belong together.
 * It folds into the lead manager's row, with its whole team.
 * What it never hides: an agent that needs Devon (a pending ask, a fault,
 * anything in Needs-you), a failed / blocked / lost report, and a "waiting on
 * manager" agent whose manager cannot answer. Those stay on the row. Only the
 * first group is ever labelled "Needs you" (needsDevon).
 */
import { esc } from './parts.js?v=128';
import { stateOf, toneOf, workerLine, STATE, currentCrew, crewSince } from './team-view.js?v=128';
import { agoShort } from './needs-view.js?v=128';

export const KEY = 'casa.claude.hideAgents';
export const DEFAULTS = { on: true, scope: 'all', projects: [] };

/** A stored choice, normalised; null when there is none (or it is unreadable). */
export function normalisePrefs(v) {
  if (!v || typeof v !== 'object' || typeof v.on !== 'boolean') return null;
  return { on: v.on, scope: v.scope === 'selected' ? 'selected' : 'all', projects: Array.isArray(v.projects) ? v.projects.filter((p) => typeof p === 'string') : [], ...(v.flat === true ? { flat: true } : {}) };
}
/** This device's copy of the choice, or null when it never had one. */
export function localAgentPrefs(store = globalThis.localStorage) {
  try { return normalisePrefs(JSON.parse(store?.getItem(KEY) || 'null')); } catch { return null; }
}
/** Read the setting for the first paint; no (readable) choice is the default (on). */
export function loadAgentPrefs(store = globalThis.localStorage) {
  return localAgentPrefs(store) ?? { ...DEFAULTS };
}
/**
 * The server's answer against this device's copy. The account's choice wins;
 * an account that never chose takes this device's old per-device choice (and
 * `push` says to store it), else the default.
 */
export function pickAgentPrefs(server, local) {
  const s = normalisePrefs(server);
  if (s) return { prefs: s, push: false };
  const l = normalisePrefs(local);
  return l ? { prefs: l, push: true } : { prefs: { ...DEFAULTS }, push: false };
}
export function saveAgentPrefs(p, store = globalThis.localStorage) {
  try { store?.setItem(KEY, JSON.stringify(p)); return true; } catch { return false; /* private mode: lasts this visit */ }
}

/** Does the setting apply to this manager's project? */
export const appliesTo = (p, manager) => !!p?.on && (p.scope !== 'selected' || (p.projects || []).includes(manager?.project));

const managerStuck = (m) => !m || ['lost', 'error', 'done', 'fault'].includes(m.status) || !!m.runner_offline;

/** Something only Devon can do: an ask addressed to him, a fault, a card in Needs-you. */
export const needsDevon = (a, needSids = new Set()) => (a.pending ?? 0) > 0 || a.status === 'fault' || needSids.has(a.id);

/** A CURRENT failed / blocked / lost report: newer than when he last opened the manager, and under a day old. */
const currentTrouble = (a, manager, now) => ['failed', 'blocked', 'lost'].includes(stateOf(a)) && currentCrew([a], crewSince(manager, now), now).length > 0;

/**
 * An agent that stays on the manager's row instead of folding away: it needs
 * Devon, has current trouble, or waits on a manager who cannot answer. The
 * last two are shown, not labelled "Needs you": they are the manager's to act on.
 * Stale trouble folds away, or a worker the manager had already retried stayed
 * on a folded sub-manager for ever (Suite › Presentations, 2026-12-17).
 */
export function keepShown(a, manager, needSids = new Set(), now = Date.now()) {
  return needsDevon(a, needSids) || currentTrouble(a, manager, now) || (stateOf(a) === 'asking' && managerStuck(manager));
}

/** {shown, hidden}: `shown` is everything when the setting does not apply. */
export function splitAgents(members, manager, prefs, needs = [], now = Date.now()) {
  if (!appliesTo(prefs, manager)) return { shown: members, hidden: [] };
  const sids = new Set((needs || []).map((n) => n.sid));
  const shown = []; const hidden = [];
  for (const a of members) (keepShown(a, manager, sids, now) ? shown : hidden).push(a);
  return { shown, hidden };
}

/**
 * Projects rows (homeProjects) with each manager whose project has a lead
 * folded into the lead's row as `subs`. Always on (Devon, 2026-12-11: the
 * Suite parts still cluttered the list because this followed "Hide agents",
 * which his account had off); only prefs.flat ("Show every project as its own
 * card") keeps the flat list. A lead is the stored one (overview.project_leads
 * [{runner, project, lead}]) or, when none is stored, the longest other
 * project on the same runner whose name plus a space starts this one's
 * ("Suite Files" -> "Suite"). Follows a chain to its top (a cycle folds
 * nothing). What the part needs (a pending ask, a fault, an item in Needs-you)
 * does not pull it back out: it rolls up onto the lead's row (agentsBlockHtml).
 * `at` is the newest activity in the group, so a busy part keeps its lead in
 * the list.
 */
export function foldLeads(rows, leads = [], prefs, needs = []) {
  const at = (t) => t.manager.last_activity || t.manager.created_at || 0;
  if (prefs?.flat) return rows;
  const rowOf = new Map();
  for (const t of rows) {
    if (t.manager.role !== 'manager' || !t.manager.project) continue;
    const k = `${t.manager.runner}\u0000${t.manager.project}`;
    const o = rowOf.get(k);
    if (!o || (t.manager.created_at || 0) < (o.manager.created_at || 0)) rowOf.set(k, t);   // the oldest live manager is the project's
  }
  const leadOf = new Map((leads || []).map((l) => [`${l.runner}\u0000${l.project}`, l.lead]));
  const leadFor = (m) => {
    const stored = leadOf.get(`${m.runner}\u0000${m.project}`);
    if (stored) return stored;
    let best = '';
    for (const o of rowOf.values()) {
      const n = o.manager.project;
      if (o.manager.runner === m.runner && n !== m.project && m.project.startsWith(`${n} `) && n.length > best.length) best = n;
    }
    return best;
  };
  const topOf = (t) => {
    let cur = t; const seen = new Set([cur]);
    for (;;) {
      const l = leadFor(cur.manager);
      const next = l ? rowOf.get(`${cur.manager.runner}\u0000${l}`) : null;
      if (!next) return cur === t ? null : cur;
      if (seen.has(next)) return null;   // a cycle: fold nothing
      seen.add(next); cur = next;
    }
  };
  const subs = new Map();
  for (const t of rows) {
    if (t.manager.role !== 'manager' || rowOf.get(`${t.manager.runner}\u0000${t.manager.project}`) !== t) continue;
    const top = topOf(t);
    if (top) subs.set(t, top);
  }
  if (!subs.size) return rows;
  const out = rows.filter((t) => !subs.has(t)).map((t) => ({ ...t, subs: [], at: at(t) }));
  const byTop = new Map(out.map((t) => [rows.find((r) => r.manager === t.manager), t]));
  for (const [t, top] of subs) { const o = byTop.get(top); o.subs.push(t); o.at = Math.max(o.at, at(t)); }
  for (const o of out) o.subs.sort((a, b) => at(b) - at(a));
  return out.sort((a, b) => b.at - a.at);
}

/** The cards that ask something of Devon (a finished team is news, not a task). */
const actionSids = (needs) => new Set((needs || []).filter((n) => n.kind !== 'team').map((n) => n.sid));

/** Does this folded sub-manager (or one of its agents) need Devon himself? Rolls up to its lead's row. */
export function subNeeds(t, needs = []) {
  const sids = actionSids(needs);
  return needsDevon(t.manager, sids) || (t.members || []).some((a) => needsDevon(a, sids));
}

/** One folded sub-manager in the peek: name, state, its team (working / done) and last activity; tap opens it. */
function subRowHtml(t, needs = [], now = Date.now()) {
  const crew = t.members || [];
  const run = crew.filter((a) => stateOf(a) === 'working').length;
  const done = crew.filter((a) => stateOf(a) === 'done').length;
  const need = subNeeds(t, needs);
  const bad = !need && crew.some((a) => currentTrouble(a, t.manager, now));
  const tone = need ? 'wait' : bad ? 'bad' : run || ['running', 'starting'].includes(t.manager.status) ? 'run' : 'idle';
  const label = need ? 'Needs you' : bad ? 'Worker trouble' : run ? 'Working' : 'Idle';
  const line = [crew.length ? `${crew.length} agent${crew.length === 1 ? '' : 's'}` : 'No agents', run ? `${run} working` : '', done ? `${done} done` : '', agoShort(t.manager.last_activity || t.manager.created_at || now, now)].filter(Boolean).join(' · ');
  return `<button class="tw-row ${tone}" type="button" data-sid="${esc(t.manager.id)}"><i class="pdot ${tone}"></i><span class="tw-b"><b>${esc(t.manager.title || t.manager.project)}</b><span class="tw ${tone}">${label}</span></span><span class="tw-l">${esc(line)}</span></button>`;
}

const WEIGHT = { run: 0, wait: 1, held: 1, warn: 2, bad: 2, ok: 3, idle: 4 };

/** The "N agents" button under a manager's row, and (open) the peek list. `subs`: folded sub-managers' rows (foldLeads), listed first. */
export function agentsBlockHtml(manager, hidden, open = false, now = Date.now(), subs = [], needs = []) {
  if (!hidden.length && !subs.length) return '';
  const run = [...hidden, ...subs.flatMap((t) => t.members || [])].filter((a) => stateOf(a) === 'working').length;
  const need = subs.filter((t) => subNeeds(t, needs)).length;
  const count = [subs.length ? `${subs.length} sub-manager${subs.length === 1 ? '' : 's'}` : '', hidden.length ? `${hidden.length} agent${hidden.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
  const list = [...hidden].sort((a, b) => (WEIGHT[toneOf(a)] ?? 5) - (WEIGHT[toneOf(b)] ?? 5) || (a.created_at ?? 0) - (b.created_at ?? 0)).map((a) => {
    const tone = toneOf(a);
    return `<button class="tw-row ${tone}" type="button" data-sid="${esc(a.id)}"><i class="pdot ${tone}"></i><span class="tw-b"><b>${esc(a.title)}</b><span class="tw ${tone}">${esc((STATE[stateOf(a)] || [stateOf(a)])[0])}</span></span><span class="tw-l">${esc(workerLine(a, now))}</span></button>`;
  }).join('');
  return `<div class="pagents"><button type="button" class="pagbtn${need ? ' need' : ''}" data-agents-toggle="${esc(manager.id)}" aria-expanded="${open}"><span>${count}${run ? ` · ${run} working` : ''}${need ? ` · ${need} need${need === 1 ? 's' : ''} you` : ''}</span><i aria-hidden="true">${open ? '▴' : '▾'}</i></button>${open ? `<div class="pagpeek">${subs.map((t) => subRowHtml(t, needs, now)).join('')}${list}</div>` : ''}</div>`;
}

/** The settings panel on the home. `names` = every project name that has a manager. */
export function agentPrefsHtml(p, names = []) {
  const sel = p.scope === 'selected';
  return `<div class="pagset" role="group" aria-label="Agent visibility">
    <label class="ctoggle"><input type="checkbox" data-agpref="on"${p.on ? ' checked' : ''}><span><b>Hide agents that report to a manager</b><s>Lists only managers and your own sessions. Their agents fold into an "N agents" button on the manager's row. A project that reports to another project (Edit → Reports to) folds into that project's row too. Anything that needs you (a question, a fault, a failed or lost agent) still shows. Saved to your account, so every device follows it.</s></span></label>
    <label class="ctoggle"><input type="checkbox" data-agpref="flat"${p.flat ? ' checked' : ''}><span><b>Show every project as its own card</b><s>Off: a project that reports to another (its name starts with the other's, or Edit → Reports to) folds into that project's card as "N sub-managers". Its state, working agents and anything that needs you roll up there.</s></span></label>
    <div class="pagscope"${p.on ? '' : ' hidden'}>
      <label><input type="radio" name="agscope" value="all" data-agpref="scope"${sel ? '' : ' checked'}> All projects</label>
      <label><input type="radio" name="agscope" value="selected" data-agpref="scope"${sel ? ' checked' : ''}> Only these projects</label>
      ${sel ? `<div class="pagpick">${names.length ? names.map((n) => `<label><input type="checkbox" data-agpref="project" value="${esc(n)}"${p.projects.includes(n) ? ' checked' : ''}> ${esc(n)}</label>`).join('') : '<s>No projects yet.</s>'}</div>` : ''}
    </div></div>`;
}

/** The always-visible switch in the Projects header, and the ▾ that opens the scope panel. */
export function hideSwitchHtml(p, panelOpen = false) {
  return `<button type="button" class="hswitch" role="switch" aria-checked="${!!p?.on}" data-agents-quick title="Hide agents that report to a manager"><i aria-hidden="true"></i><span>Hide agents</span></button><button type="button" class="hact hswopt" data-agents-prefs aria-pressed="${!!panelOpen}" aria-label="Hide agents: options">${panelOpen ? '▴' : '▾'}</button>`;
}

/** Edit mode: which project this manager's project reports to (same machine). */
export function leadPickerHtml(manager, projectNames = [], leads = []) {
  if (manager.role !== 'manager' || !manager.project) return '';
  const cur = (leads || []).find((l) => l.runner === manager.runner && l.project === manager.project)?.lead || '';
  const names = [...new Set([...projectNames, ...(cur ? [cur] : [])])].filter((n) => n !== manager.project).sort();
  if (!names.length) return '';
  return `<label class="hpe hlead">Reports to <select data-proj-lead data-runner="${esc(manager.runner)}" data-project="${esc(manager.project)}"><option value="">nobody</option>${names.map((n) => `<option value="${esc(n)}"${n === cur ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`;
}
