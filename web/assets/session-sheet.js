/*
 * The chat's quiet furniture: the ⋯ bottom sheet (model, permissions, ask
 * before deploy, context numbers, Hand off, Move machine, Archive), the
 * composer chips (model · mode · context) and a worker's read-along bar.
 * Pure functions from data to HTML; app.js owns the clicks and the fetches.
 */
import { svg } from './icons.js?v=133';
import { esc } from './parts.js?v=133';
import { MODES, accountLabel, accountUsageLine, archivable, handoffable, limitNote, machineName } from './claude-view.js?v=133';
import { ktok, meterHtml } from './usage-view.js?v=133';

const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0));
const runnerOf = (ov, id) => (ov?.runners || []).find((r) => r.id === id) || null;
const SHORT = { acceptEdits: 'Edits' };
const modeWord = (m) => SHORT[m] || (MODES.find(([k]) => k === m) || [m, m || 'Ask'])[1];

/** The model as a person says it: the runner's label when it has one, else the id minus the vendor prefix. */
export function modelWord(s, ov) {
  const ms = runnerOf(ov, s?.runner)?.models || [];
  const hit = ms.find((m) => m.value === s?.model);
  if (hit?.label) return hit.label;
  return s?.model ? prettyModel(s.model) : 'Default model';
}

/** "claude-sonnet-5-5" -> "Sonnet 5.5"; anything unrecognised loses only its vendor prefix. */
export function prettyModel(id) {
  const t = String(id).replace(/^claude-/, '');
  const m = /^([a-z]+)-(\d+)(?:-(\d+))?(?:[-@].*)?$/.exec(t);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : t;
}

/** The runner option a full model id belongs to: an exact value, else its family alias ("sonnet"). */
export function modelOption(models, id) {
  if (!id) return '';
  if (models.some((m) => m.value === id)) return id;
  const fam = /^(?:claude-)?([a-z]+)-\d/.exec(String(id))?.[1];
  return fam && models.some((m) => m.value === fam) ? fam : id;
}

/** family / version / flavour of a runner model option, from its id ("claude-opus-4-8", "opus[1m]") or else its label ("Opus 4.8"). null if neither parses. */
export function parseModel(m) {
  const v = String(m?.value ?? '').replace(/^claude-/, '');
  let x = /^([a-z]+)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?(\[[^\]]*\])?$/.exec(v);
  if (x && x[2]) return { family: x[1], ver: [+x[2], +(x[3] || 0)], flavor: x[4] || '' };
  const l = /^([A-Za-z]+) (\d+)(?:\.(\d+))?\s*(.*)$/.exec(String(m?.label ?? ''));
  if (l) return { family: l[1].toLowerCase(), ver: [+l[2], +(l[3] || 0)], flavor: (x?.[4] || '') || l[4].trim().toLowerCase() };
  return x ? { family: x[1], ver: null, flavor: x[4] || '' } : null;
}

const cmpVer = (a, b) => (a?.[0] ?? -1) - (b?.[0] ?? -1) || (a?.[1] ?? -1) - (b?.[1] ?? -1);

/**
 * The Model pills: one per family (and flavour, e.g. a 1M-context variant), the newest version only,
 * labelled "Opus 4.8". Newest comes from parsing versions, so a new model shows up by itself.
 * An unversioned alias ("opus") is kept only when its family has no versioned option.
 * The session's current model, when it is not one of these, is added last as "Opus 4.6 (current)".
 * Returns [[value, label], ...] and the value to mark selected.
 */
export function modelPills(models, curId) {
  const best = new Map();
  const out = [];
  for (const m of models) {
    const p = parseModel(m);
    if (!p) { out.push({ m, order: out.length }); continue; }
    const k = `${p.family}${p.flavor}`;
    const have = best.get(k);
    if (!have) { const e = { m, p, order: out.length }; best.set(k, e); out.push(e); continue; }
    if (cmpVer(p.ver, have.p.ver) > 0) { have.m = m; have.p = p; }
  }
  const pills = out.map(({ m, p }) => {
    const word = p?.ver ? `${p.family[0].toUpperCase()}${p.family.slice(1)} ${p.ver[0]}${p.ver[1] ? `.${p.ver[1]}` : ''}${p.flavor ? ` ${/^\[/.test(p.flavor) ? p.flavor.slice(1, -1) : p.flavor}` : ''}` : (m.label || m.value);
    return [m.value, word];
  });
  const cur = modelOption(models, curId || '');
  if (cur) {
    const hit = pills.find(([v]) => v === cur);
    if (!hit) {
      const orig = models.find((m) => m.value === cur);
      pills.push([cur, `${orig?.label || prettyModel(cur)} (current)`]);
    }
  }
  return { pills, cur };
}

/**
 * Where this session's context stands. `hot` = the nudge threshold is
 * crossed (the same rule as the Usage nudge: `meter.nudge.on`, else context over the threshold).
 * null until the meter has loaded: a chip never guesses.
 */
export function contextState(meter) {
  if (!meter || meter.ok === false || meter.error || meter.ctx == null) return null;
  const hot = !!meter.nudge?.on || (meter.settings?.nudge_ctx != null && meter.ctx > meter.settings.nudge_ctx);
  return { ctx: meter.ctx, hot, label: ktok(meter.ctx) };
}

/**
 * Has a queued compaction happened? Judged on the conversation: the fixed base
 * under it (~110K for a manager) never shrinks. `q.size` is compactSize() when asked.
 */
export const compactSize = (meter) => meter?.conversation ?? meter?.ctx ?? null;
export const compactDone = (q, meter) => compactSize(meter) != null && compactSize(meter) < q.size * 0.8;

/** model · mode · context, above the input. Tapping any of them opens the sheet. */
export function composerChipsHtml({ s = null, ov = null, meter = null, ext = false } = {}) {
  const c = contextState(meter);
  if (!s && !c) return '';
  const chip = (cls, text) => `<button type="button" class="cchipq${cls ? ` ${cls}` : ''}" data-ssheet>${text}</button>`;
  const parts = [];
  if (s && !ext) parts.push(chip('', esc(modelWord(s, ov))), chip('', esc(modeWord(s.mode))));
  if (c) parts.push(chip(c.hot ? 'hot' : '', `Context ${esc(c.label)}${c.hot ? ' · hand off soon' : ''}`));
  return parts.length ? `<div class="cchipsq" aria-label="Model, permissions and context">${parts.join('')}</div>` : '';
}

/** The loud half of the old limit line: a rejected subscription stays in the header; a warning moves into the sheet. */
export function limitBanner(events) {
  const n = limitNote(events);
  return n.includes('cline bad') ? n : '';
}

const seg = (name, opts, cur, disabled) => `<div class="sgseg" role="radiogroup">${opts.map(([v, l]) => `<button type="button" role="radio" aria-checked="${v === cur}" class="${v === cur ? 'on' : ''}" data-ss-set="${name}" data-v="${esc(v)}"${disabled ? ' disabled' : ''}>${esc(l)}</button>`).join('')}</div>`;
const row = (label, body, attrs = '') => `<div class="sgrow"${attrs}><span>${label}</span>${body}</div>`;
const act = (attr, label, { danger = false, disabled = false } = {}) => `<button type="button" class="sgact${danger ? ' danger' : ''}" ${attr}${disabled ? ' disabled' : ''}><span>${label}</span><i>${svg('chevron_right')}</i></button>`;

/**
 * The sheet. `ctx`: { s, ov, online, meter, events, team, ext, extItem, extState }.
 * A session casa runs gets everything; a terminal session gets Hand off and Archive.
 */
export function sessionSheetHtml({ s = null, ov = null, online = true, meter = null, events = [], team = null, ext = null, compactQ = false } = {}) {
  if (ext) {
    const r = runnerOf(ov, ext.runner);
    const canHand = (r?.features || []).includes('handoff1');
    return `<div class="sggrab"></div>
      <h3>${esc(ext.item?.title || 'Terminal session')}</h3>
      <p class="sgsub">Terminal · ${esc(machineName(r, ov) || ext.runner)}</p>
      ${meter ? `<div class="sgctx">${meterHtml(meter, { controllable: false })}</div>` : ''}
      ${ext.state === 'resumable' ? `${canHand ? act('data-ext-handoff', 'Hand off to a fresh session') : ''}${act('data-ext-archive', 'Archive this session', { danger: true })}` : '<p class="sgnote">Hand off and Archive are there once it stops running in the terminal.</p>'}`;
  }
  const r = runnerOf(ov, s.runner);
  const manager = s.role === 'manager' && !s.parent_id;
  const worker = !!s.parent_id;
  const models = (r?.models || []).filter((m) => m.value !== 'default');
  const { pills, cur: curModel } = modelPills(models, s.model || '');
  const modelOpts = models.length ? pills : [['', modelWord(s, ov)]];
  const acct = s.account;
  const kind = manager ? 'Manager' : worker ? 'Worker' : 'Session';
  const usage = accountUsageLine(s, ov);
  const ctxLine = [s.tokens_out ? `${tokens(s.tokens_in)} in · ${tokens(s.tokens_out)} out` : '', meter?.ctx != null ? `${ktok(meter.ctx)} context` : ''].filter(Boolean).join(' · ');
  const askDeploy = manager ? (team?.root?.ask_deploy ?? s.ask_deploy) : null;
  const busy = ['starting', 'running', 'waiting'].includes(s.status) || !online;
  const canMeterAct = !!meter?.controllable && s.status !== 'fault';
  const teamN = (team?.members || []).filter((m) => m.id !== s.id).length;
  return `<div class="sggrab"></div>
    <h3>${esc(s.title)}</h3>
    <p class="sgsub">${[kind, esc(machineName(r, ov) || s.machine || s.runner), acct ? `${esc(accountLabel(acct))} subscription` : ''].filter(Boolean).join(' · ')}</p>
    ${acct && s.account_reason && !worker ? `<p class="sgsub">Picked: ${esc(s.account_reason)}</p>` : ''}
    ${worker ? '' : `${row('Model', seg('model', modelOpts, curModel, !online), ' data-wrap')}
    ${row('Permissions', seg('mode', MODES.map(([k]) => [k, modeWord(k)]), s.mode, false))}`}
    ${manager ? row('Ask before deploy', `<label class="sgsw"><input type="checkbox" data-ss-askdeploy${askDeploy ? ' checked' : ''}><i></i><s>${askDeploy ? 'On' : 'Off'}</s></label>`) : ''}
    ${row('Context', `<span class="sgval${meter && contextState(meter)?.hot ? ' hot' : ''}">${esc(ctxLine || 'No numbers yet')}</span>`)}
    ${handoffable(s) ? act('data-handoff', manager ? 'Hand off to a fresh manager' : 'Hand off to a fresh session', { disabled: !online }) : ''}
    ${handoffable(s) && !manager ? act('data-handoff data-kind="machine"', 'Move to another machine', { disabled: !online }) : ''}
    ${archivable(s) ? act(`data-archive="${esc(s.id)}"`, manager ? `Archive project chat${teamN ? ' and its team' : ''}` : 'Archive this session', { danger: true }) : ''}
    ${usage || meter || limitNote(events) ? `<details class="sgmore"${contextState(meter)?.hot ? ' open' : ''}><summary>Usage details</summary>${usage ? `<p class="sgnum">${usage}</p>` : ''}${limitNote(events)}${meter ? meterHtml(meter, { controllable: canMeterAct, offline: !online, running: ['starting', 'running', 'waiting'].includes(s.status), pending: !!compactQ }) : ''}</details>` : ''}`;
}

/** What a worker's view has where the composer would be: why it is read-only, and the way to the manager. */
export function readAlongHtml(managerTitle) {
  return `<div class="ccomp cwlock cread"><p class="cnote lock">${svg('visibility')}<span><b>Reading along.</b> Workers answer to ${managerTitle ? esc(managerTitle) : 'their manager'}.</span></p>
    <button type="button" class="casktomgr" data-ask-manager>Ask manager</button></div>`;
}

/** The text "Ask manager" puts in the manager's composer. */
export const askManagerDraft = (workerTitle) => `About ${workerTitle || 'a worker'}: `;
