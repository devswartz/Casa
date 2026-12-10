/*
 * "Hide agents that report to a manager" (Devon, 2026-12-10). A per-device
 * view setting (localStorage, like the other display preferences): it only
 * changes what the Claude home draws. Nothing on the server changes, and
 * nothing is archived or stopped.
 *
 * What it hides: the workers / sub-managers under a manager, from its row's
 * crew bar, its activity line and its counts. They fold into one "N agents"
 * button on the manager's row that opens a peek list.
 * What it never hides: an agent that needs Devon (a pending ask, a fault, a
 * failed / blocked / lost report, anything in Needs-you) and a "waiting on
 * manager" agent whose manager cannot answer. Those stay on the row.
 */
import { esc } from './parts.js?v=64';
import { stateOf, toneOf, workerLine, STATE } from './team-view.js?v=64';

export const KEY = 'casa.claude.hideAgents';
export const DEFAULTS = { on: false, scope: 'all', projects: [] };

/** Read the setting; anything unreadable is the default (off). */
export function loadAgentPrefs(store = globalThis.localStorage) {
  try {
    const v = JSON.parse(store?.getItem(KEY) || 'null');
    if (!v || typeof v !== 'object') return { ...DEFAULTS };
    return { on: v.on === true, scope: v.scope === 'selected' ? 'selected' : 'all', projects: Array.isArray(v.projects) ? v.projects.filter((p) => typeof p === 'string') : [] };
  } catch { return { ...DEFAULTS }; }
}
export function saveAgentPrefs(p, store = globalThis.localStorage) {
  try { store?.setItem(KEY, JSON.stringify(p)); return true; } catch { return false; /* private mode: lasts this visit */ }
}

/** Does the setting apply to this manager's project? */
export const appliesTo = (p, manager) => !!p?.on && (p.scope !== 'selected' || (p.projects || []).includes(manager?.project));

const managerStuck = (m) => !m || ['lost', 'error', 'done', 'fault'].includes(m.status) || !!m.runner_offline;

/** An agent that must stay visible: it needs Devon, or cannot reach a manager who could help. */
export function needsDevon(a, manager, needSids = new Set()) {
  if ((a.pending ?? 0) > 0 || a.status === 'fault' || needSids.has(a.id)) return true;
  const st = stateOf(a);
  if (['failed', 'blocked', 'lost'].includes(st)) return true;
  return st === 'asking' && managerStuck(manager);
}

/** {shown, hidden}: `shown` is everything when the setting does not apply. */
export function splitAgents(members, manager, prefs, needs = []) {
  if (!appliesTo(prefs, manager)) return { shown: members, hidden: [] };
  const sids = new Set((needs || []).map((n) => n.sid));
  const shown = []; const hidden = [];
  for (const a of members) (needsDevon(a, manager, sids) ? shown : hidden).push(a);
  return { shown, hidden };
}

const WEIGHT = { run: 0, wait: 1, warn: 2, bad: 2, ok: 3, idle: 4 };

/** The "N agents" button under a manager's row, and (open) the peek list. */
export function agentsBlockHtml(manager, hidden, open = false, now = Date.now()) {
  if (!hidden.length) return '';
  const run = hidden.filter((a) => stateOf(a) === 'working').length;
  const list = [...hidden].sort((a, b) => (WEIGHT[toneOf(a)] ?? 5) - (WEIGHT[toneOf(b)] ?? 5) || (a.created_at ?? 0) - (b.created_at ?? 0)).map((a) => {
    const tone = toneOf(a);
    return `<button class="tw-row ${tone}" type="button" data-sid="${esc(a.id)}"><i class="pdot ${tone}"></i><span class="tw-b"><b>${esc(a.title)}</b><span class="tw ${tone}">${esc((STATE[stateOf(a)] || [stateOf(a)])[0])}</span></span><span class="tw-l">${esc(workerLine(a, now))}</span></button>`;
  }).join('');
  return `<div class="pagents"><button type="button" class="pagbtn" data-agents-toggle="${esc(manager.id)}" aria-expanded="${open}"><span>${hidden.length} agent${hidden.length === 1 ? '' : 's'}${run ? ` · ${run} working` : ''}</span><i aria-hidden="true">${open ? '▴' : '▾'}</i></button>${open ? `<div class="pagpeek">${list}</div>` : ''}</div>`;
}

/** The settings panel on the home. `names` = every project name that has a manager. */
export function agentPrefsHtml(p, names = []) {
  const sel = p.scope === 'selected';
  return `<div class="pagset" role="group" aria-label="Agent visibility">
    <label class="ctoggle"><input type="checkbox" data-agpref="on"${p.on ? ' checked' : ''}><span><b>Hide agents that report to a manager</b><s>Lists only managers and your own sessions. Their agents fold into an "N agents" button on the manager's row. Anything that needs you (a question, a fault, a failed or lost agent) still shows. Saved on this device only.</s></span></label>
    <div class="pagscope"${p.on ? '' : ' hidden'}>
      <label><input type="radio" name="agscope" value="all" data-agpref="scope"${sel ? '' : ' checked'}> All projects</label>
      <label><input type="radio" name="agscope" value="selected" data-agpref="scope"${sel ? ' checked' : ''}> Only these projects</label>
      ${sel ? `<div class="pagpick">${names.length ? names.map((n) => `<label><input type="checkbox" data-agpref="project" value="${esc(n)}"${p.projects.includes(n) ? ' checked' : ''}> ${esc(n)}</label>`).join('') : '<s>No projects yet.</s>'}</div>` : ''}
    </div></div>`;
}
