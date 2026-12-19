/*
 * Hand off: rendering only (src/handoff.ts is the procedure). Pure functions
 * from API data to HTML, so the page, the self-tests and design shots share them.
 *
 *   handoffSheetHtml   the sheet: where to (same project / another project /
 *                      another machine), the local-only warning, Hand off.
 *   handoffCardHtml    the progress card in the session: six steps.
 *   handoffDocHtml     one handoff document.
 *   archivedHtml       the list's Archived filter.
 */
import { svg } from './icons.js?v=113';
import { esc } from './parts.js?v=113';

const machineOf = (r) => r?.machine || r?.id || '';
const short = (id) => String(id ?? '').slice(0, 8);

/** The targets on offer, for a source on runner `src.runner` in project `src.project`. */
/** A machine's accounts as words ("work or personal"): each session there is picked by availability. */
const acctWords = (r) => (r?.accounts || []).map((a) => a.name).join(' or ');

export function targetsOf(ov, src) {
  const runners = (ov?.runners || []).filter((r) => r.online && !r.fault && (r.features || []).includes('handoff1'));
  const home = runners.find((r) => r.id === src.runner) || null;
  const otherProjects = (home?.projects || []).filter((p) => p.name !== src.project);
  const otherMachines = runners.filter((r) => r.id !== src.runner);
  return { home, otherProjects, otherMachines };
}

/**
 * `form`: { kind: 'same'|'project'|'machine', project, runner, mproject, commit_push }.
 * `check`: the server's local-only check for a machine target ({ warnings, other_account }), or
 * { loading: true }. `src`: { kind: 'casa'|'terminal', runner, project, title, manager }.
 */
export function handoffSheetHtml({ ov, src, form = {}, check = null, busy = false }) {
  const { home, otherProjects, otherMachines } = targetsOf(ov, src);
  const kind = src.manager ? 'same' : form.kind || 'same';
  const srcR = (ov?.runners || []).find((r) => r.id === src.runner);
  const opt = (k, title, sub, body = '', disabled = false) => `<label class="hopt${kind === k ? ' on' : ''}${disabled ? ' off' : ''}"><input type="radio" name="kind" value="${k}"${kind === k ? ' checked' : ''}${disabled ? ' disabled' : ''}><span><b>${title}</b><s>${sub}</s>${kind === k ? body : ''}</span></label>`;
  const projSel = otherProjects.length ? `<select name="project">${otherProjects.map((p) => `<option value="${esc(p.name)}"${p.name === form.project ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>` : '';
  const mr = otherMachines.find((r) => r.id === form.runner) || otherMachines[0];
  const machSel = mr ? `<select name="runner">${otherMachines.map((r) => `<option value="${esc(r.id)}"${r.id === mr.id ? ' selected' : ''}>${esc(machineOf(r))} · ${esc(acctWords(r))}</option>`).join('')}</select>
    <select name="mproject">${(mr.projects || []).map((p) => `<option value="${esc(p.name)}"${p.name === form.mproject ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>` : '';
  let warn = '';
  if (kind === 'machine' && mr) {
    // No default account: a move lands on another account only when the target shares none of this machine's.
    const other = !(mr.accounts || []).some((a) => (srcR?.accounts || []).some((b) => b.name === a.name));
    if (check?.loading) warn = '<p class="hnote">Checking what exists only on this machine…</p>';
    else if (check?.warnings?.length) {
      warn = `<div class="hwarn"><b>${svg('error')}Work that exists only on ${esc(machineOf(srcR))}</b><ul>${check.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
        ${src.kind === 'casa' ? `<label class="ctoggle"><input type="checkbox" name="commit_push"${form.commit_push ? ' checked' : ''}><span><b>Commit &amp; push first</b><s>The session commits its branch and pushes it before writing the handoff.</s></span></label>` : '<p class="hnote">A terminal session cannot do it for you: push it from the terminal first, or the new session will not have it.</p>'}</div>`;
    } else if (check && !check.error) warn = '<p class="hnote ok">Clean and pushed: nothing exists only on this machine.</p>';
    else if (check?.error) warn = `<p class="hnote bad">Could not check: ${esc(check.error)}</p>`;
    if (other) warn = `<p class="hnote">Moves to the <b>${esc(acctWords(mr))}</b> account, which cannot see this machine's files or memory.</p>${warn}`;
  }
  const how = src.kind === 'terminal'
    ? 'A short session on the light model writes the handoff from the transcript; then a new session starts from it.'
    : src.manager ? 'The manager finishes up and writes its handoff; its workers carry over to the new manager.'
      : 'This session finishes its step, writes a handoff and checks it; a new session starts from it. This one is archived, read-only.';
  return `<form class="hsheet" data-form="handoff">
    <h3>Hand off</h3>
    <p class="hsub">${esc(how)}</p>
    <div class="hopts">
      ${opt('same', 'Same project, fresh context', `${esc(src.project || '')} on ${esc(machineOf(home) || src.runner)}`)}
      ${src.manager ? '' : opt('project', 'Another project', `on ${esc(machineOf(home) || src.runner)}`, projSel, !otherProjects.length)}
      ${src.manager ? '' : opt('machine', 'Another machine or account', otherMachines.length ? otherMachines.map(machineOf).map(esc).join(', ') : 'none online', machSel, !otherMachines.length)}
    </div>
    ${src.manager ? '<p class="hnote">A manager is handed off within its project: its team lives here.</p>' : ''}
    ${warn}
    <div class="acts"><button type="button" class="no" data-hcancel>Cancel</button><button type="submit" class="yes hgo"${busy ? ' disabled' : ''}>${busy ? 'Starting…' : 'Hand off'}</button></div>
  </form>`;
}

/** The request body for the sheet's form state. */
export function handoffTarget(form, src, ov) {
  const { otherMachines } = targetsOf(ov, src);
  if (form.kind === 'project' && form.project) return { runner: src.runner, project: form.project };
  if (form.kind === 'machine') {
    const r = otherMachines.find((x) => x.id === form.runner) || otherMachines[0];
    if (r) return { runner: r.id, project: form.mproject && r.projects.some((p) => p.name === form.mproject) ? form.mproject : r.projects[0]?.name };
  }
  return { runner: src.runner, project: src.project };
}

const STEP_ICON = { todo: '', run: '<i class="hspin"></i>', ok: '✓', warn: '!', fail: '✕', skip: '–' };

/** The progress card: one per hand off, always its latest state. */
export function handoffCardHtml(e) {
  const t = e.target || {};
  const state = e.state || 'running';
  const head = state === 'done' ? 'Handed off' : state === 'refused' ? 'Hand off refused' : state === 'failed' ? 'Hand off stopped' : 'Handing off';
  const where = `${esc(t.machine || t.runner || '')}${t.project ? ` · ${esc(t.project)}` : ''}${t.cross ? ' <em>another machine</em>' : ''}`;
  const steps = (e.steps || []).map((s) => `<li class="${esc(s.state)}"><i>${STEP_ICON[s.state] ?? ''}</i><span><b>${esc(s.label)}</b>${s.detail ? `<s>${esc(s.detail)}</s>` : ''}</span></li>`).join('');
  const links = [];
  if (state === 'done' && e.new_id) links.push(`<a href="#claude/${esc(e.new_id)}" data-sid="${esc(e.new_id)}">Open the new session</a>`);
  if (state === 'done' || e.doc_path) links.push(`<a href="#claude/handoff/${esc(e.hid)}" data-hdoc="${esc(e.hid)}">Read the handoff</a>`);
  return `<div class="hcard ${esc(state)}" data-key="h-${esc(e.hid)}">
    <div class="hcard-h">${svg('update')}<b>${head}</b><s>→ ${where}</s></div>
    ${e.src?.kind === 'terminal' ? `<p class="hnote">From the terminal session “${esc(e.src.title || short(e.src.id))}”</p>` : ''}
    <ol class="hsteps">${steps}</ol>
    ${e.why && state !== 'done' ? `<p class="hwhy">${esc(e.why)}</p>` : ''}
    ${(e.warnings || []).length ? `<div class="hwarn small">${e.warnings.map((w) => `<p>⚠ ${esc(w)}</p>`).join('')}</div>` : ''}
    ${links.length ? `<p class="hlinks">${links.join('')}</p>` : ''}
  </div>`;
}

/** The handoff document, with where it came from and where it is stored. `md` is claude-view's renderer. */
export function handoffDocHtml(d, md) {
  if (!d) return '<p class="empty">loading…</p>';
  if (d.error) return `<p class="empty">${esc(d.error)}</p>`;
  const t = d.target || {};
  const src = d.source || {};
  const from = src.in_casa ? `<a href="#claude/${esc(src.id)}" data-sid="${esc(src.id)}">${esc(src.title || short(src.id))}</a>` : `${esc(src.title || short(src.id))} <em>(terminal)</em>`;
  const to = d.new_id ? `<a href="#claude/${esc(d.new_id)}" data-sid="${esc(d.new_id)}">${esc(t.machine || t.runner)} · ${esc(t.project)}</a>` : `${esc(t.machine || t.runner)} · ${esc(t.project)} <em>(${esc(d.state)})</em>`;
  // The provenance lines ("> …") are drawn as the header; the body is the template.
  const body = String(d.doc || '').split('\n').filter((l) => !l.startsWith('> ')).join('\n');
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back">${svg('chevron_left')}<span>Back</span></button><span class="chead-t"><b>Handoff</b><s>${new Date(d.requested_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</s></span></div>
    <dl class="hmeta"><dt>From</dt><dd>${from}</dd><dt>To</dt><dd>${to}</dd>${d.doc_path ? `<dt>Saved</dt><dd><code>${esc(d.doc_path)}</code></dd>` : ''}</dl>
    ${(d.warnings || []).length ? `<div class="hwarn">${d.warnings.map((w) => `<p>⚠ ${esc(w)}</p>`).join('')}</div>` : ''}
    ${d.doc ? `<article class="hdoc">${md(body)}</article>` : `<p class="empty">No document${d.detail ? `: ${esc(d.detail)}` : ''}.</p>`}`;
}

/**
 * The Archived filter: casa sessions (moved or archived; a manager stands for
 * its whole team), archived terminal sessions, and hidden projects. casa
 * sessions can be brought back or deleted; delete asks first (app.js).
 */
export function archivedHtml(a, now = Date.now(), ago = () => '') {
  if (!a) return '<p class="empty">loading…</p>';
  if (a.error) return `<p class="cwarn">Could not load the archive: ${esc(a.error)}</p>`;
  const moved = (id, title) => (id ? `<span class="hmoved">→ moved to <a href="#claude/${esc(id)}" data-sid="${esc(id)}">${esc(title || short(id))}</a></span>` : '');
  const team = (s) => (s.members ? `<span>Manager, ${s.members} in its team</span>` : '');
  const casa = (a.sessions || []).map((s) => `<div class="crow arch"><span class="crow-t"><a href="#claude/${esc(s.id)}" data-sid="${esc(s.id)}"><b>${esc(s.title)}</b></a>
      <span class="hacts">${s.moved_to ? '' : `<button type="button" class="hunarch" data-unarchive-sid="${esc(s.id)}">Unarchive</button>`}<button type="button" class="hunarch hdel" data-delete-sid="${esc(s.id)}">Delete</button></span></span>
    <span class="crow-s"><span class="cproj">${esc(s.project)}</span><span>${esc(ago(s.last_activity, now))}</span>${team(s)}</span>${moved(s.moved_to, s.moved_title)}</div>`).join('');
  const term = (a.terminal || []).map((h) => `<div class="crow arch ext"><span class="crow-t"><b>${esc(h.title || short(h.tid))}</b>${h.moved_to ? '' : `<button type="button" class="hunarch" data-unarchive="${esc(h.runner)}/${esc(h.tid)}">Unarchive</button>`}</span>
    <span class="crow-s"><i class="corg" title="Started in a terminal">${svg('terminal')}</i><span>${esc(h.runner)}</span><span>${esc(ago(h.archived_at, now))}</span></span>${moved(h.moved_to, h.moved_title)}</div>`).join('');
  const projects = (a.projects || []).map((p) => `<div class="crow arch"><span class="crow-t"><b>${esc(p.project)}</b><button type="button" class="hunarch" data-unhide-project="${esc(p.project)}" data-hide-runner="${esc(p.runner)}">Show again</button></span>
    <span class="crow-s"><span>${esc(p.runner)}</span>${p.hidden_at ? `<span>hidden ${esc(ago(p.hidden_at, now))}</span>` : ''}</span></div>`).join('');
  if (!casa && !term && !projects) return '<p class="empty">Nothing archived.</p>';
  return `${casa ? `<h4 class="hgrp">Sessions</h4>${casa}` : ''}${term ? `<h4 class="hgrp">Terminal sessions</h4>${term}` : ''}${projects ? `<h4 class="hgrp">Hidden projects</h4>${projects}` : ''}`;
}

/** The Archive confirmation's words, from GET …/archive's plan. */
export function archiveConfirm(s, plan) {
  const w = plan?.workers?.length || 0;
  const n = plan?.members || 0;
  const stops = [w ? `${w} working worker${w === 1 ? '' : 's'} will be stopped` : '', plan?.live ? `the ${n ? 'manager' : 'session'} will be closed` : ''].filter(Boolean);
  return {
    title: `Archive “${s?.title || 'this session'}”${n ? ' and its team' : ''}?`,
    body: `${n ? `It and the ${n} session${n === 1 ? '' : 's'} in its team leave the list; Archived shows them as one and can bring them back.` : 'It leaves the list; Archived shows it and can bring it back.'}${stops.length ? ` First, ${stops.join(' and ')}.` : ''} No transcript is touched.`,
    yes: stops.length ? 'Stop and archive' : 'Archive',
  };
}

/** The Delete confirmation's words. */
export function deleteConfirm(s) {
  const team = s?.members ? ` and the ${s.members} session${s.members === 1 ? '' : 's'} in its team` : '';
  return {
    title: `Delete “${s?.title || 'this session'}”${team ? ' and its team' : ''}?`,
    body: `casa forgets it${team}: its log here, its pending questions and the images casa stored for it. This cannot be undone. The transcripts on the machines are NOT touched (Claude Code keeps them), and usage history stays in the totals.`,
    yes: 'Delete',
  };
}

/** Above a moved session's (empty) composer: where the work went. */
export function movedHtml(s, title) {
  return `<p class="cnote lock hmovedbar">${svg('update')}<span>Handed off: this session is read-only history. Continue in <a href="#claude/${esc(s.moved_to)}" data-sid="${esc(s.moved_to)}">${esc(title || 'the new session')}</a>.</span></p>`;
}
