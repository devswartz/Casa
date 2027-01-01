/*
 * Claude: Claude Code sessions from the phone. Rendering only.
 *
 * Pure functions from API data to HTML, free of fetching and of the DOM, so
 * the same code draws the live page, the self-tests and tools/design shots.
 *
 * The transcript is NOT a raw log. Tool calls are drawn by what they are:
 * edits as diffs, Bash as a command with its output folded away, TodoWrite as
 * a live checklist pinned above the conversation, subagents as one folded
 * group with their own steps inside, ExitPlanMode as a plan to approve.
 */
import { svg } from './icons.js?v=149';
import { esc } from './parts.js?v=149';
import { paceCardHtml } from './pace-view.js?v=149';
import { accountUsageCardsHtml, machinesDotsHtml, dayTime } from './usage-view.js?v=149';
import { activityLine, faultHtml, faultInfo, idleCrewLine, staleCrewLine, projectRowHtml, resumeBannerHtml, resumeClock, teamEventHtml, teamToolLine, teamsOf } from './team-view.js?v=149';
import { agoShort, needsHtml } from './needs-view.js?v=149';
import { agentPrefsHtml, agentsBlockHtml, foldLeads, hideSwitchHtml, leadPickerHtml, splitAgents } from './agent-visibility.js?v=149';
import { terminalsModel } from './terminals-view.js?v=149';
import { handoffCardHtml } from './handoff-view.js?v=149';
import { agentPreview, agentSender, agentTitle } from './claude-agentmsg.js?v=149';

export const MODES = [
  ['default', 'Ask'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan'], ['bypassPermissions', 'Bypass'],
];
const modeLabel = (m) => (MODES.find(([k]) => k === m) || [m, m])[1];

const STATUS = {
  starting: ['Starting', 'run'], running: ['Running', 'run'], waiting: ['Waiting for you', 'wait'],
  idle: ['Ready', 'ok'], done: ['Done', 'ok'], error: ['Error', 'bad'], fault: ['Stopped', 'bad'],
  lost: ['Session ended', 'idle'],
};
export function badge(status, online = true, runner = null) {
  const [label, cls] = STATUS[status] || [status, 'idle'];
  // (what a fault was is said by faultInfo, team-view.js: not every fault is the billing guard)
  return `<span class="cbadge ${cls}">${esc(label)}</span>${online ? '' : `<span class="cbadge off">${esc(offlineKind(runner).badge)}</span>`}`;
}

export function ago(ms, now = Date.now()) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 50) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0));
const base = (p) => String(p ?? '').split(/[\\/]/).pop();

// ---------------------------------------------------------------- markdown ---
/** Small and safe: everything is escaped first, links must be http(s). */
export function md(src) {
  const parts = String(src ?? '').split('```');
  return parts.map((p, i) => (i % 2
    ? `<pre class="code"><code>${esc(p.replace(/^[\w+#.-]*\n/, ''))}</code></pre>`
    : mdBlocks(p))).join('');
}

function inline(t) {
  return esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function mdBlocks(t) {
  const out = [];
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    if (list) { out.push(`<${list.tag}>${list.items.map((x) => `<li>${inline(x)}</li>`).join('')}</${list.tag}>`); list = null; }
  };
  for (const line of t.split('\n')) {
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (h) { flush(); out.push(`<h4>${inline(h[2])}</h4>`); continue; }
    if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (para.length) { const l = list; list = null; flush(); list = l; }
      if (!list || list.tag !== tag) { flush(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (list) flush();
    para.push(line);
  }
  flush();
  return out.join('');
}

// -------------------------------------------------------------------- diff ---
/**
 * A line diff: [{t:' '|'-'|'+', s}]. LCS, bounded — past ~250k cells it
 * degrades to "all removed, all added", which is still honest.
 */
export function diffLines(a, b) {
  const A = String(a ?? '').split('\n');
  const B = String(b ?? '').split('\n');
  if (A.length * B.length > 250_000) return [...A.map((s) => ({ t: '-', s })), ...B.map((s) => ({ t: '+', s }))];
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: ' ', s: A[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ t: '-', s: A[i++] });
    else out.push({ t: '+', s: B[j++] });
  }
  while (i < n) out.push({ t: '-', s: A[i++] });
  while (j < m) out.push({ t: '+', s: B[j++] });
  return out;
}

/** Unchanged runs longer than 2*ctx+1 fold into an ellipsis row. */
export function diffHtml(a, b, ctx = 2, max = 200) {
  const d = diffLines(a, b);
  const rows = [];
  let run = [];
  const flushRun = (isEnd) => {
    if (run.length > ctx * 2 + 1) {
      rows.push(...(rows.length ? run.slice(0, ctx) : []));
      rows.push({ t: '…', s: `${run.length - (rows.length ? ctx : 0) - (isEnd ? 0 : ctx)} unchanged lines` });
      if (!isEnd) rows.push(...run.slice(-ctx));
    } else rows.push(...run);
    run = [];
  };
  for (const r of d) { if (r.t === ' ') run.push(r); else { flushRun(false); rows.push(r); } }
  flushRun(true);
  const add = d.filter((r) => r.t === '+').length;
  const del = d.filter((r) => r.t === '-').length;
  const shown = rows.slice(0, max);
  return `<div class="diff"><div class="dstat"><b class="da">+${add}</b> <b class="dd">−${del}</b></div>${shown.map((r) =>
    `<div class="dl ${r.t === '+' ? 'add' : r.t === '-' ? 'del' : r.t === '…' ? 'gap' : ''}"><i>${r.t === '…' ? '' : esc(r.t)}</i><span>${esc(r.s)}</span></div>`).join('')}${rows.length > max ? `<div class="dl gap"><i></i><span>${rows.length - max} more lines</span></div>` : ''}</div>`;
}

// ------------------------------------------------------------------- media ---
export function mediaHtml(f, caption) {
  if (!f) return '<div class="cmedia gone">File unavailable</div>';
  // Deleted for its age (src/claude-file-retention.ts): the server says so in plain words.
  if (f.removed) return `<div class="cmedia gone">${esc(f.removed)}${caption ? `: ${esc(caption)}` : ''}</div>`;
  const cap = caption ? `<figcaption>${esc(caption)}</figcaption>` : '';
  const open = `<a class="copen" href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.name)}</a>`;
  if (/^image\//.test(f.mime)) {
    return `<figure class="cmedia"><a href="${esc(f.url)}" target="_blank" rel="noopener"><img src="${esc(f.url)}" alt="${esc(f.name)}" loading="lazy"></a>${cap}</figure>`;
  }
  if (f.mime === 'text/html') {
    // sandbox WITHOUT allow-same-origin: the page runs, but in an opaque
    // origin that can never see casa's cookie. The server sends the same
    // sandbox as a CSP header, for a direct visit to the URL.
    return `<figure class="cmedia html"><iframe src="${esc(f.url)}" sandbox="allow-scripts" loading="lazy" title="${esc(f.name)}"></iframe>${cap}<div class="cmeta">${open}</div></figure>`;
  }
  if (f.mime === 'application/pdf') {
    return `<figure class="cmedia pdf"><iframe src="${esc(f.url)}" loading="lazy" title="${esc(f.name)}"></iframe>${cap}<div class="cmeta">${open}</div></figure>`;
  }
  return `<a class="cfile" href="${esc(f.url)}" download="${esc(f.name)}">${svg('attach_file')}<span><b>${esc(f.name)}</b><s>${esc(f.mime)} · ${tokens(f.size)}B</s></span></a>${cap ? `<p class="ccap">${esc(caption)}</p>` : ''}`;
}

// ------------------------------------------------------------- tool cards ---
const TOOL_ICON = { Bash: 'terminal', Task: 'account_tree', Agent: 'account_tree', TodoWrite: 'checklist' };

function oneLine(name, input) {
  const i = input || {};
  switch (name) {
    case 'Read': return base(i.file_path) + (i.offset ? ` · from line ${i.offset}` : '');
    case 'Glob': return i.pattern;
    case 'Grep': return `${i.pattern}${i.path ? ` in ${base(i.path)}` : ''}`;
    case 'WebFetch': return i.url;
    case 'WebSearch': return i.query;
    case 'Skill': return i.skill || i.command;
    default: return name.startsWith('mcp__casa__') ? teamToolLine(name, i) : '';
  }
}

function outputHtml(res, open = false) {
  if (!res) return '<div class="tpend">running…</div>';
  if (res.stopped) return '<div class="tpend">did not finish</div>';
  const imgs = (res.files_meta || []).filter(Boolean).map((f) => mediaHtml(f)).join('');
  const text = String(res.text || '').trim();
  if (!text && !imgs) return '';
  const lines = text.split('\n').length;
  return `${text ? `<details class="tout${res.error ? ' err' : ''}"${open || res.error ? ' open' : ''}><summary>${res.error ? 'Error' : 'Output'}${lines > 1 ? ` · ${lines} lines` : ''}</summary><pre>${esc(text)}</pre></details>` : ''}${imgs}`;
}

export function todoHtml(todos, live = false) {
  const list = Array.isArray(todos) ? todos : [];
  const done = list.filter((t) => t.status === 'completed').length;
  return `<div class="ctodo${live ? ' live' : ''}"><div class="ctodo-h">${svg('checklist')}<b>Plan</b><s>${done}/${list.length} done</s></div><ul>${list.map((t) =>
    `<li class="${esc(t.status || 'pending')}"><i></i><span>${esc(t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content)}</span></li>`).join('')}</ul></div>`;
}

function toolBody(name, input, res, children) {
  const i = input || {};
  switch (name) {
    case 'Bash':
      return `<div class="tcmd"><code>${esc(i.command)}</code></div>${i.description ? `<p class="tdesc">${esc(i.description)}</p>` : ''}${outputHtml(res)}`;
    case 'Edit':
      return `<div class="tpath">${esc(i.file_path)}${i.replace_all ? ' <em>all</em>' : ''}</div>${diffHtml(i.old_string, i.new_string)}${res?.error ? outputHtml(res, true) : ''}`;
    case 'MultiEdit':
      return `<div class="tpath">${esc(i.file_path)}</div>${(i.edits || []).map((e) => diffHtml(e.old_string, e.new_string)).join('')}${res?.error ? outputHtml(res, true) : ''}`;
    case 'Write': {
      const lines = String(i.content ?? '').split('\n').length;
      return `<div class="tpath">${esc(i.file_path)} <em>${lines} lines</em></div><details class="tout"><summary>Contents</summary>${diffHtml('', i.content, 2, 400)}</details>${res?.error ? outputHtml(res, true) : ''}`;
    }
    case 'TodoWrite':
      return todoHtml(i.todos);
    case 'ExitPlanMode':
      return `<div class="cplan">${md(i.plan)}</div>`;
    case 'AskUserQuestion':
      return `<div class="cq">${(i.questions || []).map((q) => `<p><b>${esc(q.question)}</b></p>`).join('')}</div>${outputHtml(res)}`;
    case 'Task':
    case 'Agent':
      return `${i.prompt ? `<details class="tout"><summary>Brief</summary><pre>${esc(i.prompt)}</pre></details>` : ''}
        ${children?.length ? `<details class="tsub"><summary>${children.length} step${children.length === 1 ? '' : 's'} inside</summary>${children.join('')}</details>` : ''}
        ${res ? `<details class="tout"><summary>Report</summary><div class="cmd">${md(res.text)}</div></details>` : '<div class="tpend">working…</div>'}`;
    default: {
      const line = oneLine(name, i);
      if (line) return outputHtml(res);
      return `<details class="tout"><summary>Input</summary><pre>${esc(JSON.stringify(i, null, 2))}</pre></details>${outputHtml(res)}`;
    }
  }
}

function toolCard(t, res, children, asked) {
  // A call waiting on Devon is drawn once, in the approval card below the
  // transcript; here it is only a one-line placeholder that says so.
  if (asked && !res) {
    return `<div class="ctool wait" data-key="t-${esc(t.id)}"><div class="thd">${svg(TOOL_ICON[t.name] || 'deployed_code')}<b>${esc(t.name)}</b><s>waiting for you</s><i class="tdot"></i></div></div>`;
  }
  const name = t.name || 'tool';
  const pretty = name.startsWith('mcp__') ? name.split('__').slice(1).join(' · ') : name;
  const title = name === 'Task' || name === 'Agent' ? `Subagent${t.input?.subagent_type ? ` · ${t.input.subagent_type}` : ''}`
    : name === 'TodoWrite' ? 'Updated the plan' : name === 'ExitPlanMode' ? 'Plan' : pretty;
  const sub = name === 'Task' || name === 'Agent' ? t.input?.description : oneLine(name, t.input);
  const state = !res ? (asked === false ? 'bad' : 'run') : res.stopped ? 'idle' : res.error ? 'bad' : 'ok';
  return `<div class="ctool ${state}" data-key="t-${esc(t.id)}"><div class="thd">${svg(TOOL_ICON[name] || 'deployed_code')}<b>${esc(title)}</b>${sub ? `<s>${esc(sub)}</s>` : ''}<i class="tdot"></i></div>${toolBody(name, t.input, res, children)}</div>`;
}

// -------------------------------------------------------------- transcript ---
/**
 * Events -> view model. Tool results attach to their call; anything a
 * subagent did (parent set) is gathered under its Task/Agent card.
 */
export function buildLog(events) {
  const tools = new Map();
  const results = new Map();
  const kids = new Map();
  let todos = null;
  const asked = new Map();     // tool_use_id -> true while waiting, false once answered
  const handoffs = new Map();  // hid -> the latest progress event (only that one is drawn)
  for (const ev of events) if (ev.e.k === 'handoff') handoffs.set(ev.e.hid, ev);
  for (const { e } of events) {
    if (e.k === 'ask' && e.tool_use_id) asked.set(e.tool_use_id, e.rid);
    if (e.k === 'answered') for (const [id, rid] of asked) if (rid === e.rid) asked.set(id, null);
    if (e.k === 'tool') { tools.set(e.id, e); if (e.name === 'TodoWrite') todos = e.input?.todos ?? todos; }
    if (e.k === 'result') results.set(e.id, e);
  }
  const top = [];
  for (const ev of events) {
    const e = ev.e;
    const parent = e.parent && tools.has(e.parent) ? e.parent : null;
    if (e.k === 'result') continue;
    if (parent) { if (!kids.has(parent)) kids.set(parent, []); kids.get(parent).push(ev); continue; }
    top.push(ev);
  }
  // A call with no result that a LATER turn, prompt or stop has passed by
  // never finished (interrupted, denied, or lost to a runner restart). Saying
  // "running…" forever would be a confident lie.
  const stale = new Set();
  const pos = new Map(events.map((x, i) => [x.e.k === 'tool' ? x.e.id : null, i]));
  const ends = events.map((x, i) => ((x.e.k === 'turn' || x.e.k === 'user' || (x.e.k === 'status' && ['lost', 'error', 'fault', 'done'].includes(x.e.status))) ? i : -1)).filter((i) => i >= 0);
  for (const [id, t] of tools) {
    if (results.has(id)) continue;
    const at = pos.get(id);
    if (ends.some((i) => i > at)) stale.add(t.id);
  }
  return { top, tools, results, kids, todos, asked, stale, handoffs };
}

function itemHtml(ev, log, now) {
  const e = ev.e;
  switch (e.k) {
    case 'user': {
      const imgs = (e.images_meta || []).filter(Boolean).map((f) => (f.removed ? mediaHtml(f) : `<img src="${esc(f.url)}" alt="">`)).join('');
      const files = (e.files || []).map((p) => `<span class="chipf">${svg('attach_file')}${esc(base(p))}</span>`).join('');
      // An agent's nudge (agent-c6 through the admin API) is labelled, never passed off as Devon's.
      const who = e.agent ? `<div class="cfrom">From ${esc(e.agent)}</div>` : '';
      return `<div class="cuser${e.agent ? ' agent' : ''}">${who}${imgs ? `<div class="cimgs">${imgs}</div>` : ''}${e.text ? `<div class="cbub">${esc(e.text)}</div>` : ''}${files ? `<div class="cfiles">${files}</div>` : ''}</div>`;
    }
    case 'text': return `<div class="ctext">${md(e.text)}</div>`;
    case 'thinking': return `<details class="cthink"><summary>Thinking</summary><div>${md(e.text)}</div></details>`;
    case 'tool': {
      if (e.name === 'mcp__casa__show_user') return '';
      const children = (log.kids.get(e.id) || []).map((c) => itemHtml(c, log, now)).filter(Boolean);
      const a = log.asked.get(e.id);
      if (log.stale.has(e.id)) return toolCard(e, { text: '', stopped: true }, children);
      return toolCard(e, log.results.get(e.id), children, typeof a === 'string' ? true : undefined);
    }
    case 'show': return `<div class="cshow">${mediaHtml(e.file, e.caption)}</div>`;
    case 'answered':
      if (e.by === 'lost') return '<div class="cline bad">An approval expired: the runner restarted</div>';
      if (e.by === 'aborted' || e.by === 'interrupt') return '';
      return `<div class="cline">${e.behavior === 'allow' ? (e.always ? 'Allowed for this session' : 'Allowed') : `Declined${e.message ? `: ${esc(e.message)}` : ''}`}</div>`;
    case 'init':
      return `<div class="cline meta">${esc(e.model || '')} · ${esc(modeLabel(e.mode))} · apiKeySource <b class="${e.apiKeySource === 'none' ? 'okk' : 'badk'}">${esc(e.apiKeySource)}</b></div>`;
    case 'turn': {
      const u = e.usage || {};
      return `<div class="cline meta${e.subtype === 'success' ? '' : ' bad'}">${e.subtype === 'success' ? 'Turn done' : esc(e.error || e.subtype)}${e.ms ? ` · ${(e.ms / 1000).toFixed(1)}s` : ''}${u.output != null ? ` · ${tokens((u.input || 0) + (u.cache_read || 0) + (u.cache_write || 0))} in / ${tokens(u.output)} out` : ''}</div>`;
    }
    case 'limit': return ''; // shown once, under the header (limitNote)
    case 'autoresume': return autoResumeLine(e);
    case 'fault':
      return faultHtml(`${e.code}: ${e.detail}`);
    case 'note': return `<div class="cline${e.level === 'error' ? ' bad' : e.level === 'warn' ? ' warn' : ''}">${e.link ? `<a href="#claude/${esc(e.link)}" data-sid="${esc(e.link)}">${esc(e.text)}</a>` : esc(e.text)}${e.doc ? ` · <a href="#claude/handoff/${esc(e.doc)}" data-hdoc="${esc(e.doc)}">Read the handoff</a>` : ''}</div>`;
    case 'handoff': return log.handoffs?.get(e.hid) === ev ? handoffCardHtml(e) : '';
    default: return teamEventHtml(e) ?? '';
  }
}

/** The runner's auto-resume, as a line in the transcript (runner/src/autoresume.mjs). */
export function autoResumeLine(e) {
  const of = e.cap != null ? ` (${e.count || 0} of ${e.cap} in 24 h)` : '';
  if (e.state === 'scheduled') return `<div class="cline warn">Usage limit hit · resumes by itself at ${esc(resumeClock(e.due || e.at))}${e.why ? ` · ${esc(e.why)}` : ''}</div>`;
  if (e.state === 'unknown') return `<div class="cline bad">Usage limit hit, reset time unknown: it will not resume by itself</div>`;
  if (e.state === 'capped') return `<div class="cline bad">Usage limit hit again; not resuming by itself${esc(of)}</div>`;
  if (e.state === 'resumed') return `<div class="cline">Resumed after the usage limit reset${esc(of)}</div>`;
  if (e.state === 'off') return `<div class="cline">Auto-resume off${e.why ? `: ${esc(e.why)}` : ''}</div>`;
  return '';
}

/** The one subscription warning, from the latest limit event: for the header, not the transcript. */
export function limitNote(events, now = Date.now()) {
  let e = null;
  for (const x of events || []) if (x.e.k === 'limit') e = x.e;
  const i = e?.info || {};
  if (!e || (i.status === 'allowed' && !(i.utilization >= 0.75))) return '';
  return `<div class="cline ${i.status === 'rejected' ? 'bad' : 'warn'}">Subscription limit${i.type ? ` (${esc(String(i.type).replace(/_/g, ' '))})` : ''}: ${esc(i.status)}${i.utilization != null ? ` · ${Math.round(i.utilization * 100)}% used` : ''}${i.resetsAt ? ` · resets ${esc(dayTime(i.resetsAt * 1000, now))}` : ''}</div>`;
}

// Everything between a person's message and the reply is folded into one muted
// row. Messages, replies, shown media, faults, handoff cards and anything
// waiting on the user stay in the open.
const FOLDED = new Set(['thinking', 'tool', 'note', 'limit', 'answered', 'init', 'turn', 'team', 'wask', 'wanswer']);
// The line about deleted old messages (a note with `purged`, src/claude-retention.ts) stays in the open too.
const isFolded = (ev, log) => FOLDED.has(ev.e.k) && !ev.e.purged && !(ev.e.k === 'tool' && typeof log.asked.get(ev.e.id) === 'string' && !log.results.has(ev.e.id));
const shortTool = (n) => String(n || 'tool').replace(/^mcp__/, '').split('__').pop();

function stepsHtml(run, log, now) {
  const cards = run.map((ev) => itemHtml(ev, log, now)).filter(Boolean);
  if (!cards.length) return '';
  let steps = 0; let started = 0; let merged = 0; let bad = false; let live = null;
  for (const { e } of run) {
    if (e.k === 'thinking') steps++;
    if (e.k === 'tool') {
      if (e.name === 'mcp__casa__show_user') continue;
      steps++;
      if (/start_worker$/.test(e.name)) started++;
      if (/merge_worker$/.test(e.name)) merged++;
      const res = log.results.get(e.id);
      if (res?.error) bad = true;
      if (!res && !log.stale.has(e.id)) live = e;
    }
    if ((e.k === 'turn' && e.subtype !== 'success') || (e.k === 'note' && e.level === 'error') || (e.k === 'team' && ['failed', 'blocked'].includes(e.state))) bad = true;
  }
  const bits = [steps ? `${steps} step${steps === 1 ? '' : 's'}` : `${cards.length} event${cards.length === 1 ? '' : 's'}`];
  if (started) bits.push(`started ${started} worker${started === 1 ? '' : 's'}`);
  if (merged) bits.push(`merged ${merged}`);
  const key = `g-${run[0].seq ?? run[0].e.id ?? ''}`;
  return `<details class="csteps${live ? ' live' : ''}${bad ? ' bad' : ''}" data-key="${esc(key)}"><summary>${svg('chevron_right')}<span>${esc(bits.join(' · '))}</span>${bad ? '<i class="sbad" title="Something failed"></i>' : ''}${live ? `<em><i class="tdot"></i>${esc(shortTool(live.name))}</em>` : ''}</summary><div class="stepsb">${cards.join('')}</div></details>`;
}

/**
 * Agent messages the reader opened (by the group's first seq). Module state,
 * not DOM state: the log is repainted whole on every event. Only an OPEN group
 * puts its full text in the page, so a chat full of long manager status
 * messages stays small and cheap to repaint.
 */
export const agentOpen = new Set();

/** One muted row for a run of messages from the same agent; the full text only while open. */
export function agentRowHtml(g) {
  const key = `a-${g.items[0].seq ?? g.items[0].e.id ?? ''}`;
  const open = agentOpen.has(key);
  const n = g.items.length;
  const first = n === 1 ? agentPreview(g.items[0].e) : '';
  const body = open ? `<div class="cabody" id="${esc(key)}">${g.items.map((x) => `<p>${esc(x.e.text)}</p>`).join('')}</div>` : '';
  return `<div class="cagent${open ? ' open' : ''}" data-key="${esc(key)}"><button type="button" class="cahd" data-agent="${esc(key)}" aria-expanded="${open}"${open ? ` aria-controls="${esc(key)}"` : ''}>`
    + `<span class="caic" aria-hidden="true">↔</span><b>${esc(agentTitle(g.sender, n))}</b>${first ? `<s>${esc(first)}</s>` : ''}${svg('chevron_right')}</button>${body}</div>`;
}

export function logHtml(events, now = Date.now()) {
  const log = buildLog(events);
  const out = [];
  let run = [];
  let grp = null;
  const flush = () => { if (run.length) out.push(stepsHtml(run, log, now)); run = []; };
  const flushGrp = () => { if (grp) out.push(agentRowHtml(grp)); grp = null; };
  for (const ev of log.top) {
    if (isFolded(ev, log)) { flushGrp(); run.push(ev); continue; }
    const sender = agentSender(ev.e);
    if (sender) {
      flush();
      if (grp && grp.sender.key === sender.key) grp.items.push(ev);
      else { flushGrp(); grp = { sender, items: [ev] }; }
      continue;
    }
    const h = itemHtml(ev, log, now);
    if (!h) continue; // invisible items do not break a run
    flush();
    flushGrp();
    out.push(h);
  }
  flush();
  flushGrp();
  return out.filter(Boolean).join('');
}

export const latestTodos = (events) => buildLog(events).todos;

// ------------------------------------------------------------ pending asks ---
function askInputHtml(a) {
  const i = a.input || {};
  switch (a.tool) {
    case 'Bash': return `<div class="tcmd"><code>${esc(i.command)}</code></div>${i.description ? `<p class="tdesc">${esc(i.description)}</p>` : ''}`;
    case 'Edit': return `<div class="tpath">${esc(i.file_path)}</div>${diffHtml(i.old_string, i.new_string)}`;
    case 'MultiEdit': return `<div class="tpath">${esc(i.file_path)}</div>${(i.edits || []).map((e) => diffHtml(e.old_string, e.new_string)).join('')}`;
    case 'Write': return `<div class="tpath">${esc(i.file_path)}</div>${diffHtml('', i.content, 2, 60)}`;
    case 'casa_manager_fable':
    case 'casa_deploy': return `<div class="cplan">${md(i.task)}</div>${i.model ? `<p class="tdesc">on ${esc(i.model)}</p>` : ''}`;
    default: {
      const line = oneLine(a.tool, i);
      return line ? `<div class="tpath">${esc(line)}</div>` : `<pre class="cjson">${esc(JSON.stringify(i, null, 2))}</pre>`;
    }
  }
}

export function askHtml(a) {
  const rid = esc(a.rid);
  if (a.tool === 'AskUserQuestion') {
    const qs = a.input?.questions || [];
    return `<form class="cask q" data-rid="${rid}" data-kind="question">
      <div class="ahd2">${svg('forum')}<b>Claude has ${qs.length === 1 ? 'a question' : 'questions'}</b></div>
      ${qs.map((q, n) => `<fieldset data-q="${n}" data-multi="${q.multiSelect ? 1 : 0}"><legend>${q.header ? `<em>${esc(q.header)}</em>` : ''}${esc(q.question)}</legend>
        ${(q.options || []).map((o) => `<label class="copt"><input type="${q.multiSelect ? 'checkbox' : 'radio'}" name="q${n}" value="${esc(o.label)}"><span><b>${esc(o.label)}</b>${o.description ? `<s>${esc(o.description)}</s>` : ''}</span></label>`).join('')}
        <input class="cother" name="o${n}" placeholder="Something else…" autocomplete="off"></fieldset>`).join('')}
      <div class="cacts"><button type="button" class="no" data-act="deny">Skip</button><button type="submit" class="yes" data-act="answer">Answer</button></div>
    </form>`;
  }
  if (a.tool === 'ExitPlanMode') {
    return `<form class="cask plan" data-rid="${rid}" data-kind="plan">
      <div class="ahd2">${svg('checklist')}<b>Claude has a plan</b></div>
      <div class="cplan">${md(a.input?.plan)}</div>
      <input class="cmsg" name="msg" placeholder="Or tell Claude what to change…" autocomplete="off">
      <div class="cacts three"><button type="button" class="no" data-act="deny">Keep planning</button><button type="button" class="yes" data-act="allow">Approve</button><button type="button" class="yes alt" data-act="allow-edits">Approve, auto-accept edits</button></div>
    </form>`;
  }
  return `<form class="cask" data-rid="${rid}" data-kind="tool">
    <div class="ahd2">${svg(TOOL_ICON[a.tool] || 'deployed_code')}<b>${esc(a.title || `Claude wants to use ${a.tool}`)}</b></div>
    ${a.reason ? `<p class="tdesc">${esc(a.reason)}</p>` : ''}
    ${askInputHtml(a)}
    <input class="cmsg" name="msg" placeholder="Or tell Claude what to do instead…" autocomplete="off">
    <div class="cacts"><button type="button" class="no" data-act="deny">Deny</button><button type="button" class="yes" data-act="allow">Allow</button></div>
  </form>`;
}

/**
 * "5h 7% · 7d 74% · as of 2:14 PM" — the subscription's own windows, as the
 * runner last saw them in a rate_limit_event. Never a cost: on a subscription
 * the SDK's dollar figure is notional and is not shown anywhere.
 */
export function usageLine(u, now = Date.now()) {
  const w = u?.windows;
  if (!w) return '';
  const pct = (x) => `${Math.round((x.utilization <= 1 ? x.utilization * 100 : x.utilization))}%`;
  const parts = [];
  if (w.five_hour) parts.push(`5h ${pct(w.five_hour)}`);
  if (w.seven_day) parts.push(`7d ${pct(w.seven_day)}`);
  if (!parts.length) return '';
  const at = new Date(u.at);
  const when = now - u.at < 86_400_000 ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : at.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return esc(`${parts.join(' · ')} · as of ${when}`);
}

/**
 * The session page's line: the windows of the account THIS session runs on
 * ("Work · 5h 7% · 7d 74% · as of 2:14 PM"). There is no machine default:
 * no account yet (not started) is no line.
 */
export function accountUsageLine(s, ov, now = Date.now()) {
  const name = s?.account;
  const a = (ov?.accounts || []).find((x) => x.name === name);
  if (!a?.limits || a.as_of == null) return '';
  const w = (k) => a.limits[k]?.util;
  const pct = (x) => `${Math.round(x <= 1 ? x * 100 : x)}%`;
  const parts = [];
  if (w('five_hour') != null) parts.push(`5h ${pct(w('five_hour'))}`);
  if (w('seven_day') != null) parts.push(`7d ${pct(w('seven_day'))}`);
  if (!parts.length) return '';
  const at = new Date(a.as_of);
  const when = now - a.as_of < 86_400_000 ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : at.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return esc(`${accountLabel(name)} · ${parts.join(' · ')} · as of ${when}`);
}

// ------------------------------------------------------------------- pages ---
const runnerOf = (ov, id) => (ov?.runners || []).find((r) => r.id === id) || null;

/** Mirrors runner/src/external.mjs: a transcript written this recently may still have a writer. */
export const LIVE_MS = 2 * 60_000;

/**
 * What a machine is called: the name its runner reports ("HomeLab", "Work PC").
 * Before a runner has said hello since casa started, the newest session row's
 * stored name stands in; the runner's id is the last resort.
 */
export function machineName(r, ov) {
  if (r?.machine) return r.machine;
  const s = (ov?.sessions || []).find((x) => x.runner === r?.id && x.machine);
  return s?.machine || r?.id || '';
}
const machineOf = (ov, runnerId, fallback) => {
  const r = runnerOf(ov, runnerId);
  return r ? machineName(r, ov) : fallback || runnerId || '';
};

/** The runner project a directory sits in: the longest path that contains it. */
export function projectFor(projects, cwd) {
  const norm = (p) => {
    const x = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(x) ? x.toLowerCase() : x; // Windows paths compare without case
  };
  const c = norm(cwd);
  if (!c) return null;
  let best = null;
  for (const p of projects || []) {
    const q = norm(p.path);
    if ((c === q || c.startsWith(`${q}/`)) && (!best || q.length > norm(best.path).length)) best = p;
  }
  return best;
}

/**
 * A session found on a machine (not started by casa):
 *   live       its transcript moved recently (a pid still runs it, or written in the last 2 min).
 *              Watch only — never a second writer.
 *   idle       a pid still runs it, but its transcript is quiet for 10+ min. Still watch only.
 *   offline    its machine is not connected, so nothing can be sent.
 *   resumable  sending a message continues it here (the runner re-checks).
 */
export const IDLE_MS = 10 * 60_000;
export function extState(x, online = true, now = Date.now()) {
  // A pid still runs it but nothing was written for 10 min: idle in its terminal (still watch-only, never a second writer).
  if (x?.live && typeof x?.last === 'number' && now - x.last >= IDLE_MS) return 'idle';
  if (x?.live || (typeof x?.last === 'number' && now - x.last < LIVE_MS)) return 'live';
  if (!online) return 'offline';
  return 'resumable';
}

/**
 * casa's own sessions and the ones found on each machine, as one list, newest
 * first. A session casa has taken over is casa's (the runner already leaves
 * owned ids out; the id check here covers a list fetched before the take-over).
 */
export function mergeSessions(ov, ext = {}, now = Date.now()) {
  // Workers live under their manager's card, never in the main list; a
  // manager is pinned at the top (teamsOf), and a rotated-away one is history.
  const items = (ov?.sessions || []).filter((s) => !s.parent_id && !(s.role === 'manager' && !s.rotated_to)).map((s) => ({
    kind: 'casa', id: s.id, runner: s.runner, title: s.title, project: s.project,
    last: s.last_activity || s.created_at || 0, status: s.status, pending: s.pending || 0,
  }));
  const seen = new Set(items.map((i) => i.id));
  for (const r of ov?.runners || []) {
    for (const x of ext[r.id]?.sessions || []) {
      if (!x?.id || seen.has(x.id)) continue;
      seen.add(x.id);
      items.push({
        kind: 'ext', id: x.id, runner: r.id, title: x.title, cwd: x.cwd || '',
        project: projectFor(r.projects, x.cwd)?.name || base(x.cwd) || '',
        last: x.last || 0, state: extState(x, !!r.online, now), why: x.why || null,
        headless: x.headless ?? null, continued_from: x.continued_from || null, // the runner's reading of the transcript (terminals-view.js)
      });
    }
  }
  return items.sort((a, b) => b.last - a.last || (a.id < b.id ? -1 : 1));
}

export function bucketOf(ms, now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const t = d.getTime();
  if (ms >= t) return 'today';
  if (ms >= t - 86_400_000) return 'yesterday';
  if (ms >= t - 6 * 86_400_000) return 'week';
  return 'older';
}

/**
 * The time on a row, read with its group header: relative today ("4m ago"),
 * the clock under Yesterday, the weekday this week, the date before that.
 */
export function whenLabel(ms, now = Date.now()) {
  const b = bucketOf(ms, now);
  if (b === 'today') return ago(ms, now);
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (b === 'yesterday') return t;
  if (b === 'week') return `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// --- the connection indicator ---
/** on = connected, bad = connected but refusing work, or being refused; off = not connected. */
export function runnerState(r, ov) {
  if (r.fault) return 'bad';
  if (r.online) return 'on';
  return (ov?.rejected || []).some((x) => x.claimed === r.id) ? 'bad' : 'off';
}

// --- waking a sleeping machine (Wake-on-LAN, sent by another runner; src/claude.ts wakeRunner) ---
/** Offline with a wake entry: casa calls it asleep. Wake works only from sleep, so this is the one case the button is offered. */
export const asleep = (r) => !!r && !r.online && !!r.wake;
/**
 * Why a machine is not connected, in plain words (wake1 state on the runner row):
 *   asleep     offline and casa can wake it: a message sent now wakes it.
 *   notrunning a wake found the PC awake but its runner not running (needs Devon at the PC).
 *   offline    anything else: off, or no way to wake it.
 * `badge` is the short tag, `note` the sentence for the session header; `machine` fills the name.
 */
export function offlineKind(r, machine = 'The machine') {
  if (asleep(r) && r.wake.state === 'failed' && /IS awake|runner is not running/i.test(String(r.wake.error ?? ''))) {
    return { kind: 'notrunning', badge: 'Runner not running', note: `${machine} is awake but its casa runner is not running. Someone has to sign in on it; a message sent now is queued.` };
  }
  if (asleep(r)) return { kind: 'asleep', badge: 'PC asleep', note: `${machine} is asleep. A message sent now wakes it and is delivered when it is back.` };
  return { kind: 'offline', badge: 'Runner offline', note: `${machine} is offline. The history is here; a message sent now is queued and delivered when it is back.` };
}
/** The Wake button's words: progress while waiting, and the retry after a failure. */
export function wakeLabel(r, now = Date.now()) {
  const w = r?.wake;
  if (w?.state === 'waiting') return `Waking… ${Math.max(0, Math.round((now - w.started) / 1000))} s`;
  return w?.state === 'failed' ? 'Wake again' : 'Wake';
}
/** The button (a disabled one says why), or '' when the machine is not asleep. `text` overrides the label. */
export function wakeButtonHtml(r, text = '') {
  if (!asleep(r)) return '';
  const waiting = r.wake.state === 'waiting';
  const off = waiting || !r.wake.ready;
  return `<button type="button" class="mupdbtn" data-wake="${esc(r.id)}"${off ? ' disabled' : ''}${!r.wake.ready && !waiting ? ` title="${esc(`${r.wake.waker} is offline or too old to send the wake packet`)}"` : ''}>${esc(waiting || !text ? wakeLabel(r) : text)}</button>`;
}
/** The latest wake's result line; '' when there has been none or it is still going. */
export function wakeResultHtml(r, now = Date.now()) {
  const w = r?.wake;
  if (!w || w.state === 'waiting' || !w.state) return '';
  if (w.state === 'done') return `<p class="mupd ok">Woke in ${Math.round((w.ended - w.started) / 1000)} s · ${esc(ago(w.ended, now))}</p>`;
  return `<p class="mupd merr">${esc(w.error || 'It did not come back')}</p>`;
}
const wakeNote = (r) => (asleep(r) && !r.wake.ready ? `<p class="mupd merr">${esc(r.wake.waker)} sends the wake packet and is offline (or needs an update), so Wake is unavailable.</p>` : '');
export { wakeNote };

/** The newest thing that went wrong with this runner, or null. */
export function lastError(r, ov, ext = {}, now = Date.now()) {
  if (r.fault) return `${r.fault.code}: ${r.fault.detail}`;
  const rej = (ov?.rejected || []).find((x) => x.claimed === r.id);
  if (rej) return `Refused a connection: ${rej.reason} · ${ago(rej.at, now)}`;
  if (ext[r.id]?.error) return `Could not list its terminal sessions: ${ext[r.id].error}`;
  return null;
}

/** Several accounts on one machine (runner feature accounts1): where new workers go. */
export const multiAccount = (r) => (r?.accounts || []).length > 1;
const capital = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

/** The header's Auto / <account> choice for NEW sessions on this machine (Auto = by availability; an account = Devon's pin). */
export function workerAccountHtml(r) {
  if (!multiAccount(r)) return '';
  const cur = r.worker_account || 'auto';
  const can = r.online && (r.features || []).includes('accounts1');
  const opts = ['auto', ...r.accounts.map((a) => a.name)];
  return `<span class="cwacct" role="group" aria-label="New sessions run on">${opts.map((o) => `<button type="button" data-wacct="${esc(o)}" data-wacct-runner="${esc(r.id)}" aria-pressed="${o === cur}"${can ? '' : ' disabled'}>${esc(capital(o))}</button>`).join('')}</span>`;
}

/** "Personal", "Work". */
export const accountLabel = (name) => capital(name || '');

/**
 * Which subscription a NEW session on `r` will use: one account, that one;
 * several, picked by availability (no default), or Devon's pin. An account
 * with no token on this PC is never picked, so it is not offered as one.
 */
export function newSessionAccountWords(r) {
  const accts = (r?.accounts || []).filter((a) => a.token_state !== 'missing');
  if (accts.length === 1) return `${accountLabel(accts[0].name)} subscription`;
  if (!accts.length) return 'no Claude token on this PC';
  const pin = r.worker_account && r.worker_account !== 'auto' ? r.worker_account : null;
  if (pin) return `${accountLabel(pin)} subscription (pinned)`;
  const words = accts.map((a) => accountLabel(a.name)).join(' or ');
  return `${words}: whichever must be used soonest before its weekly reset${accts.some((a) => a.name === 'work') ? ' (Work favoured while its 5-hour window is nearly empty)' : ''}`;
}

// ------------------------------------------------------------ the home ---
/**
 * The Claude home (REVIEW.md section 3, mockup 01-home), in Devon's order:
 *
 *   Needs you   overview.needs[] as cards with the answer inline (needs-view.js)
 *   Projects    one row per manager, and per plain casa chat (team-view.js)
 *   Usage       one card per subscription, a tap to the Usage page (usage-view.js)
 *   In terminals  the live ones and the newest few, "All N" to #claude/terminals
 *   Archive     a row to #claude/archive
 *
 * The header says only what is WRONG (a fault, no machine
 * online, a machine offline); a healthy page has no verdict, the sections are
 * the verdict. "+" opens New. `ui.edit` = the Projects section is in Edit
 * (each row offers Archive and archive-ui's Hide project).
 */
export const HOME_TERMINALS = 3;

/** What is wrong, worst first, as [tone, words]; null when nothing is. */
export function homeVerdict(ov) {
  const runners = ov?.runners || [];
  const sessions = ov?.sessions || [];
  // A session fault shows only while it is still true: not once the session is archived, handed over, or
  // replaced by a newer healthy session of the same project (a fault is final for its session).
  const live = sessions.filter((s) => !s.parent_id && !s.archived && !s.rotated_to);
  const superseded = (s) => live.some((o) => o !== s && o.status !== 'fault' && o.runner === s.runner && o.project === s.project && o.role === s.role && (o.created_at ?? 0) > (s.created_at ?? 0));
  const faults = [
    ...runners.filter((r) => r.fault).map((r) => `${r.fault.code}: ${r.fault.detail}`),
    ...live.filter((s) => s.status === 'fault' && !superseded(s)).map((s) => s.fault),
  ];
  const offline = runners.filter((r) => !r.online);
  const kind = faults.every((f) => faultInfo(f).kind === 'billing') ? 'billing-guard fault' : 'fault';
  if (faults.length) return ['bad', `${faults.length} ${kind}${faults.length === 1 ? '' : 's'}`];
  if (!runners.length) return ['bad', 'No runners configured'];
  if (offline.length === runners.length) return ['bad', 'No machine is online'];
  if (offline.length) return ['off', offline.map((r) => `${machineName(r, ov)} ${asleep(r) ? 'asleep' : 'offline'}`).join(' and ')];
  return null;
}

/** The Projects rows' data: managers with their teams, and plain casa chats (no team), most recent first (Devon's choice, 2026-12-02). */
export function homeProjects(ov) {
  // An agent's job (spawned_by) is not a project: Needs-you shows it if it needs Devon, the Archive keeps it.
  // A session whose runner is offline cannot be doing anything: mark it so a stored "working" is never shown as running.
  const down = new Set((ov?.runners || []).filter((r) => !r.online).map((r) => r.id));
  const sessions = (ov?.sessions || []).filter((s) => !s.spawned_by).map((s) => (down.has(s.runner) ? { ...s, runner_offline: true } : s));
  const rows = [
    ...teamsOf(sessions),
    ...sessions.filter((s) => !s.parent_id && s.role !== 'manager' && !s.archived).map((s) => ({ manager: s, members: [] })),
  ];
  const at = (t) => t.manager.last_activity || t.manager.created_at || 0;   // the time the row shows
  return rows.sort((a, b) => at(b) - at(a));
}

export const PROJECT_FRESH_MS = 24 * 3600 * 1000;
/** The Projects rows split at 24 h of quiet: the default list, and the older ones behind "See older (N)". */
export function splitOlder(projects, now = Date.now()) {
  const at = (t) => t.at ?? (t.manager.last_activity || t.manager.created_at || 0);   // t.at: a folded group's newest (foldLeads)
  return { recent: projects.filter((t) => now - at(t) < PROJECT_FRESH_MS), older: projects.filter((t) => now - at(t) >= PROJECT_FRESH_MS) };
}

/** The In terminals rows: every live one, then the newest HOME_TERMINALS of the rest (not scripts). */
export function homeTerminals(ov, ext = {}, now = Date.now()) {
  const m = terminalsModel(mergeSessions(ov, ext, now), { now });
  const recent = [...m.today, ...m.earlierAll].slice(0, HOME_TERMINALS);
  return { rows: [...m.live, ...m.idle, ...recent], live: m.live.length, idle: m.idle.length, total: m.total };
}

/** Days after which a finished worker may be archived in bulk (POST /api/v1/claude/archive-old). */
export const ARCHIVE_OLD_DAYS = 5;
/** The quiet bulk-archive action under the truncated line. st: undefined | {busy} | {n} (asked, n = how many) | {error}. */
export function archiveOldHtml(st) {
  const d = ARCHIVE_OLD_DAYS;
  if (st?.error) return `<p class="cline terr">${esc(st.error)}</p>`;
  if (st && typeof st.n === 'number') {
    if (!st.n) return `<p class="cline">No finished workers older than ${d} days.</p><p class="cline"><button type="button" class="hact" data-arch-old-cancel>OK</button></p>`;
    return `<p class="cline">Archive ${st.n} finished worker${st.n === 1 ? '' : 's'} older than ${d} days? They are only hidden; Archive brings them back.</p>
      <p class="cline"><button type="button" class="hact" data-arch-old-yes${st.busy ? ' disabled' : ''}>${st.busy ? 'Archiving…' : `Archive ${st.n}`}</button> <button type="button" class="hact" data-arch-old-cancel>Cancel</button></p>`;
  }
  return `<p class="cline"><button type="button" class="hact" data-arch-old${st?.busy ? ' disabled' : ''}>${st?.busy ? 'Counting…' : `Archive finished workers older than ${d} days`}</button></p>`;
}

const sec = (title, note = '', action = '') => `<div class="hsec"><b>${title}</b>${note !== '' ? `<span>${note}</span>` : ''}${action}</div>`;

export function listHtml(ov, ext = {}, now = Date.now(), closed = {}, ui = {}) {
  if (!ov) return '<p class="empty">loading…</p>';
  const runners = ov.runners || [];
  const multi = runners.length > 1;
  const v = homeVerdict(ov);

  const warn = [];
  // A refusal that names a configured runner shows on that machine's card (Usage → Machines).
  for (const x of ov.rejected || []) if (!runners.some((r) => r.id === x.claimed)) warn.push(`Refused a runner${x.claimed ? ` claiming to be <b>${esc(x.claimed)}</b>` : ''}: ${esc(x.reason)} · ${esc(ago(x.at, now))}`);
  if (ov.push && !ov.push.configured) warn.push('Push is not configured, so you will not be told when a session needs you.');
  if (ov.push?.last_error) warn.push(`Last push failed: ${esc(ov.push.last_error)}`);
  if (ov.machine_locks?.problem) warn.push(`Machine locks: ${esc(ov.machine_locks.problem)}`);
  if (ov.files === false) warn.push('CASA_SIGNING_SECRET is unset, so images and files cannot be shown.');

  const head = `<div class="hhead"><h1>Claude</h1>${v ? `<button type="button" class="hverdict ${v[0]}" data-usage title="Machines and usage"><i></i><span>${esc(v[1])}</span></button>` : ''}<button class="hplus" data-new type="button" aria-label="New session" title="New session">${svg('add')}</button></div>`;

  // Projects. Two live managers on one project: the older keeps the plain name, the next are "· 2", "· 3".
  const unfolded = homeProjects(ov);
  // A project that reports to another (its lead) folds into the lead's row.
  const allProjects = foldLeads(unfolded, ov.project_leads, ui.agents, ov.needs);
  const { recent: projects, older: olderProjects } = splitOlder(allProjects, now);
  const mgrs = unfolded.filter((t) => t.manager.role === 'manager');
  const rank = (m) => mgrs.filter((x) => x.manager.runner === m.runner && x.manager.project === m.project && (x.manager.created_at || 0) < (m.created_at || 0)).length + 1;
  const shown = ui.older ? [...projects, ...olderProjects] : projects;
  // A plain chat's card is headed by its project (a manager's title already is the project's name, unless
  // Devon renamed it). With several cards on one project, the chat's own title follows to tell them apart.
  const card = (m) => (m.role === 'manager' || m.title_custom || !m.project ? { m, sub: '' }
    : { m: { ...m, title: m.project }, sub: unfolded.filter((x) => x.manager.runner === m.runner && x.manager.project === m.project).length > 1 && m.title ? `· ${m.title}` : '' });
  const projRows = shown.map((t) => {
    const m = t.manager;
    const { shown: crew, hidden } = splitAgents(t.members, m, ui.agents, ov.needs, now);
    // The folded sub-managers' agents count in this card's status line and crew bar.
    const rolled = (t.subs || []).flatMap((x) => x.members || []);
    const { m: head, sub } = card(m);
    const row = projectRowHtml({ manager: head, members: [...crew, ...rolled] }, {
      where: [multi ? machineOf(ov, m.runner) : '', asleep(runners.find((r) => r.id === m.runner)) ? 'asleep' : ''].filter(Boolean).join(' · '),
      when: agoShort(m.last_activity || m.created_at || now, now),
      machine: machineOf(ov, m.runner),
      notify: (ov.needs || []).some((n) => n.kind === 'notify' && n.sid === m.id),
      suffix: m.role === 'manager' && rank(m) > 1 ? `· ${rank(m)}` : sub,
      now,
    });
    const ag = agentsBlockHtml(m, hidden, !!ui.agentsOpen?.[m.id], now, t.subs || [], ov.needs);
    if (!ui.edit) return ag ? `<div class="pagw">${row}${ag}</div>` : row;
    const hide = m.project ? `<button type="button" class="hpe" data-hide-project="${esc(m.project)}" data-hide-runner="${esc(m.runner)}">Hide project</button>` : '';
    const lead = leadPickerHtml(m, (runners.find((r) => r.id === m.runner)?.projects || []).map((x) => x.name), ov.project_leads);
    const names = (runners.find((r) => r.id === m.runner)?.projects || []).map((x) => x.name);
    const subEdit = (t.subs || []).map((x) => `<span class="hsub"><b>${esc(x.manager.project)}</b>${leadPickerHtml(x.manager, names, ov.project_leads)}</span>`).join('');
    return `<div class="hpw">${row}${ag}<div class="hpedit"><button type="button" class="hpe" data-archive="${esc(m.id)}">Archive</button>${hide}${lead}${subEdit}</div></div>`;
  }).join('');
  const projActs = `${runners.length ? '<button type="button" class="hact" data-proj-new>New project</button>' : ''}${allProjects.length ? `${hideSwitchHtml(ui.agents || { on: true }, !!ui.agentsPanel)}<button type="button" class="hact" data-proj-edit aria-pressed="${!!ui.edit}">${ui.edit ? 'Done' : 'Edit'}</button>` : ''}`;
  const projSec = `${sec('Projects', projects.length || '', projActs ? `<span class="hacts">${projActs}</span>` : '')}
    ${ui.agentsPanel ? agentPrefsHtml(ui.agents || { on: true, scope: 'all', projects: [] }, [...new Set(mgrs.map((t) => t.manager.project).filter(Boolean))].sort()) : ''}
    ${projRows ? `<div class="hprojs">${projRows}</div>` : `<p class="hempty">${allProjects.length ? 'Nothing active in the last 24 hours.' : 'No projects yet. + starts one.'}</p>`}
    ${olderProjects.length ? `<button type="button" class="hact holder" data-proj-older aria-expanded="${!!ui.older}">${ui.older ? 'Hide older' : `See older (${olderProjects.length})`}</button>` : ''}
    ${ov.sessions_truncated > 0 ? `<p class="cline">${ov.sessions_truncated} older worker session${ov.sessions_truncated === 1 ? ' is' : 's are'} kept out of this list. Open a project for its full team, or archive the finished ones.</p>${archiveOldHtml(ui.oldArch)}` : ''}`;

  const usage = accountUsageCardsHtml(ov, now);
  const usageSec = usage ? `${sec('Usage', machinesDotsHtml(runners), '<button type="button" class="hact" data-usage>Details</button>')}${usage}` : '';

  // In terminals: compact one-line rows; the Terminals page has the rest.
  const term = homeTerminals(ov, ext, now);
  const looking = runners.filter((r) => r.online && !ext[r.id]?.sessions && !ext[r.id]?.error).map((r) => machineName(r, ov));
  const failed = runners.filter((r) => ext[r.id]?.error).map((r) => `${machineName(r, ov)}: ${ext[r.id].error}`);
  const trow = (r) => `<div class="trow${r.state === 'live' ? ' live' : ''}"><button class="tbody" type="button" data-ext-open="${esc(r.runner)}/${esc(r.id)}"><span class="tdot${r.state === 'live' ? ' run' : ''}"></span><b>${esc(r.title || 'Untitled')}</b><s>${esc([multi ? machineOf(ov, r.runner) : null, agoShort(r.last, now), asleep(runners.find((x) => x.id === r.runner)) ? 'asleep' : null].filter(Boolean).join(' · '))}</s></button></div>`;
  const termSec = term.total || looking.length || failed.length
    ? `${sec('In terminals', [term.live ? `${term.live} live` : '', term.idle ? `${term.idle} idle` : '', term.total > term.live + term.idle ? `${term.total - term.live - term.idle} earlier` : ''].filter(Boolean).join(' · '), term.total ? `<button type="button" class="hact" data-terminals>All ${term.total} (history)</button>` : '')}
    ${term.rows.length ? `<div class="term glass hterm">${term.rows.map(trow).join('')}</div>` : ''}
    ${failed.map((f) => `<p class="terr">Could not list terminal sessions on ${esc(f)}</p>`).join('')}
    ${looking.length ? `<p class="cline">Looking for terminal sessions on ${esc(looking.join(' and '))}…</p>` : ''}` : '';

  return `${head}
    ${warn.map((w) => `<div class="cwarn">${w}</div>`).join('')}
    ${paceCardHtml(ov, now)}
    ${needsHtml(ov.needs, now, ui.agents)}
    ${projSec}
    ${usageSec}
    ${termSec}
    <button type="button" class="harch" data-archive-page><span>Archive</span><s>archived chats, terminal sessions, hidden projects</s><i>${svg('chevron_right')}</i></button>`;
}

/**
 * "Manager" when starting: a project's manager takes the team role (one per
 * project). Its default comes from the project's settings; a project that
 * already has a manager says so and links to it instead.
 */
export function teamToggle(r, project, ov, form = {}) {
  if (!(r?.features || []).includes('team1')) return '';
  const existing = (ov?.sessions || []).find((s) => s.role === 'manager' && !s.parent_id && !s.rotated_to && !s.archived && s.status !== 'fault' && s.runner === r.id && s.project === project);
  if (existing) return `<p class="cfoot cmgr-has">${svg('account_tree')}<span>${esc(project)} has a manager: <a href="#claude/${esc(existing.id)}" data-sid="${esc(existing.id)}">${esc(existing.title)}</a>. Talk to it, or start a plain session here.</span></p>`;
  const def = (ov?.projects || []).find((p) => p.runner === r.id && p.project === project)?.manager_default === true;
  const on = form.manager === undefined || form.manager === null ? def : form.manager === true || form.manager === 'on';
  return `<label class="ctoggle"><input type="checkbox" name="manager"${on ? ' checked' : ''}><span><b>Manager</b><s>Plans and delegates to workers; you talk only to it.</s></span></label>`;
}

/** The machines a new session can go to: the online ones, then the sleeping ones that can be woken. */
export const newRunners = (ov) => [...(ov?.runners || []).filter((r) => r.online && !r.fault), ...(ov?.runners || []).filter(asleep)];

/** New on a sleeping machine: starting is allowed; casa wakes it and holds the first message (src/claude.ts start). */
export const asleepNewText = (r, ov) => `${esc(machineName(r, ov))} is asleep. Starting wakes it; the chat begins when it is back (no attachments until then).`;

export function newHtml(ov, form = {}) {
  const runners = newRunners(ov);
  if (!runners.length) return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button><b>New session</b></div><p class="empty">No runner is online.</p>`;
  const r = runners.find((x) => x.id === form.runner) || runners[0];
  const project = form.project && r.projects.some((p) => p.name === form.project) ? form.project : r.projects[0]?.name;
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button><b>New session</b></div>
    <form class="cform" data-form="new" data-asleep="${asleep(r) ? r.id : ''}">
      ${asleep(r) ? `<div class="cwarn" data-wakebox>${asleepNewText(r, ov)}${wakeResultHtml(r)}${wakeNote(r)}</div>` : ''}
      ${runners.length > 1 ? `<label>Machine<select name="runner">${runners.map((x) => `<option value="${esc(x.id)}"${x.id === r.id ? ' selected' : ''}>${esc(machineName(x, ov))}${x.online ? '' : ' (asleep)'}</option>`).join('')}</select></label>` : `<input type="hidden" name="runner" value="${esc(r.id)}">`}
      <div class="cfl">Project</div>
      <div class="cchips">${r.projects.map((p) => `<label class="cchip"><input type="radio" name="project" value="${esc(p.name)}"${p.name === project ? ' checked' : ''}><span><b>${esc(p.name)}</b><s>${esc(p.path)}</s></span></label>`).join('')}</div>
      ${teamToggle(r, project, ov, form)}
      <div class="cpair">
        <label>Model<select name="model"><option value="">Default</option>${(r.models || []).filter((m) => m.value !== 'default').map((m) => `<option value="${esc(m.value)}"${m.value === form.model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
        <label>Permissions<select name="mode">${MODES.map(([k, l]) => `<option value="${k}"${k === (form.mode || r.default_mode || 'bypassPermissions') ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
      <p class="cfoot">${esc(machineName(r, ov))} · ${esc(newSessionAccountWords(r))}</p>
      ${project ? `<p class="cfoot chidep"><button type="button" class="hunarch" data-hide-project="${esc(project)}" data-hide-runner="${esc(r.id)}">Hide ${esc(project)}</button><s>from this list; Archived can bring it back</s></p>` : ''}
    </form>`;
}

/**
 * New project (runner feature projects1): a name and an existing folder on a
 * machine. The runner checks the folder, writes its own config and lists it at
 * once, with no restart; then New session opens on it with Manager on.
 * `st` = {busy, error}. A runner that predates it says so instead of failing.
 */
export const canAddProject = (r) => !!r?.online && (r.features || []).includes('projects1');

/** "/home/agent/<folder>": beside the machine's other projects, under the one containing them. */
export function folderHint(r) {
  const paths = (r?.projects || []).map((p) => String(p.path)).filter(Boolean);
  if (!paths.length) return '';
  const sep = paths[0].includes('\\') && !paths[0].includes('/') ? '\\' : '/';
  const top = [...paths].sort((a, b) => a.length - b.length)[0];
  const contains = paths.filter((p) => p !== top && p.startsWith(top.endsWith(sep) ? top : top + sep)).length;
  const base = contains ? top : top.slice(0, Math.max(1, top.lastIndexOf(sep)));
  return `${base.replace(/[\\/]+$/, '')}${sep}folder`;
}

/** Folder browsing needs the runner's `browse1`; an older runner keeps manual typing only. */
export const canBrowse = (r) => !!r?.online && (r.features || []).includes('browse1');
/** New folder needs the runner's `mkdir1`; an older runner still browses. */
export const canMkdir = (r) => canBrowse(r) && (r.features || []).includes('mkdir1');

/** The path separator a runner uses, judged from a path it sent. */
const sepOf = (p) => (String(p || '').includes('\\') && !String(p || '').includes('/') ? '\\' : '/');
/** A path without its trailing separator, except a bare root ("/", "C:\"). */
const untrail = (p) => (/^([A-Za-z]:)?[\\/]$/.test(p) ? p : String(p).replace(/[\\/]+$/, ''));
/** `dir` + one folder name. */
export const joinPath = (dir, name) => { const d = untrail(dir); return /[\\/]$/.test(d) ? `${d}${name}` : `${d}${sepOf(d || '/')}${name}`; };

/**
 * The breadcrumb for `path`: the browsing root it lies under first (the
 * user's home reads "Home"; another root, e.g. a Windows drive "R:\", by its
 * path), then one crumb per folder below it, each with the path it opens.
 * Nothing above a root is offered: the runner would refuse it.
 */
export function crumbsOf(path, roots = []) {
  const P = untrail(String(path || ''));
  if (!P) return [];
  const win = sepOf(P) === '\\';
  const cmp = (x) => (win ? x.toLowerCase() : x);
  let root = null;
  for (const r0 of roots) {
    const R = untrail(String(r0));
    const Rs = /[\\/]$/.test(R) ? R : R + sepOf(P);
    if ((cmp(P) === cmp(R) || cmp(P).startsWith(cmp(Rs))) && (!root || R.length > root.length)) root = R;
  }
  const label = (r) => (roots.length && untrail(String(roots[0])) === r ? 'Home' : r);
  if (!root) root = win ? (/^[A-Za-z]:\\/.exec(P)?.[0] || P) : '/';
  const out = [{ label: label(root), path: root, root: true }];
  let acc = root;
  for (const seg of P.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    acc = joinPath(acc, seg);
    out.push({ label: seg, path: acc });
  }
  return out;
}

/** The folder rows, narrowed by the filter; also repainted alone while typing in it. */
export function browseRowsHtml(b, projects = []) {
  if (!b) return '';
  if (b.loading && !(b.dirs || []).length) return '<p class="cbmsg" role="status">Loading folders…</p>';
  if (b.error) return '';
  const q = String(b.filter || '').trim().toLowerCase();
  const all = b.dirs || [];
  const dirs = q ? all.filter((d) => d.toLowerCase().includes(q)) : all;
  const proj = new Map(projects.map((p) => [untrail(String(p.path)), p.name]));
  const here = crumbsOf(b.path, b.roots).at(-1)?.label || 'this folder';
  const rows = dirs.map((d) => {
    const path = joinPath(b.path, d);
    const pn = proj.get(path);
    return `<button type="button" class="cbrow" role="listitem" data-browse-go="${esc(path)}" aria-label="Open ${esc(d)}">${svg('folder')}<span>${esc(d)}${pn ? `<em>Project: ${esc(pn)}</em>` : ''}</span>${svg('chevron_right')}</button>`;
  }).join('');
  const none = !all.length
    ? `<div class="cbempty"><p>No folders in <b>${esc(here)}</b> yet.</p>${b.mkdir ? '<button type="button" class="cbbtn" data-browse-mk>New folder here</button>' : ''}</div>`
    : !dirs.length ? `<p class="cbmsg">No folder here matches “${esc(b.filter)}”.</p>` : '';
  const cut = b.truncated ? `<p class="cbmsg">Showing the first ${all.length} folders only${q ? '; the filter looks at those' : ''}. Type the path in the Folder box for one further down.</p>` : '';
  return `${rows}${none}${cut}`;
}

/**
 * The folder picker: a sheet over the page (from the bottom on a phone, a
 * roomy panel on a wide screen). Sticky head: Cancel, title, New folder; the
 * breadcrumb (every crumb opens that folder); other roots (Windows drives);
 * "Use <folder>"; the filter. Below it the folder rows scroll.
 * `b` = {runner, loading, error, path, parent, roots, dirs, truncated,
 * filter, mkdir (runner can create), mk: {name, busy, error} | null, notice}.
 */
export function browseHtml(b, projects = []) {
  if (!b) return '';
  const crumbs = crumbsOf(b.path, b.roots);
  const here = crumbs.at(-1);
  const crumbHtml = crumbs.map((c, i) => (i === crumbs.length - 1
    ? `<span class="cbcrumb cur" aria-current="location" title="${esc(c.path)}">${c.root && c.label === 'Home' ? svg('home') : ''}${esc(c.label)}</span>`
    : `<button type="button" class="cbcrumb" data-browse-go="${esc(c.path)}" title="${esc(c.path)}">${c.root && c.label === 'Home' ? svg('home') : ''}${esc(c.label)}</button><i aria-hidden="true">${svg('chevron_right')}</i>`)).join('');
  const roots = (b.roots || []).length > 1
    ? `<div class="cbroots" role="group" aria-label="Places">${b.roots.map((x, i) => `<button type="button" class="cbroot" data-browse-go="${esc(x)}" aria-pressed="${crumbs[0] && untrail(String(x)) === crumbs[0].path ? 'true' : 'false'}">${i === 0 ? `${svg('home')}Home` : esc(x)}</button>`).join('')}</div>` : '';
  const busy = b.loading || b.mk?.busy;
  const canUse = !!b.path && !b.loading && !b.error;
  const mk = b.mk
    ? `<div class="cbmk" role="group" aria-label="New folder in ${esc(here?.label || '')}">
        <input type="text" data-browse-mk-name maxlength="100" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="New folder name" aria-label="New folder name" value="${esc(b.mk.name || '')}"${b.mk.busy ? ' disabled' : ''}>
        <button type="button" class="cnew" data-browse-mk-create${b.mk.busy ? ' disabled' : ''}>${b.mk.busy ? 'Creating…' : 'Create'}</button>
        <button type="button" class="cbghost" data-browse-mk-cancel data-esc>Cancel</button>
        ${b.mk.error ? `<div class="cwarn" role="alert">Not created: ${esc(b.mk.error)}</div>` : `<s>Created inside ${esc(here?.label || 'this folder')} on this machine; you go straight into it.</s>`}
      </div>` : '';
  const mkBtn = b.mkdir === false
    ? '<button type="button" class="cbghost" data-browse-mk disabled title="New folder needs a runner update">New folder</button>'
    : `<button type="button" class="cbghost" data-browse-mk${b.mk || busy || b.error ? ' disabled' : ''}>${svg('add')}New folder</button>`;
  return `<div class="cbscrim" data-browse-close aria-hidden="true"></div>
  <div class="cbsheet" role="dialog" aria-modal="true" aria-labelledby="cbtitle" tabindex="-1" data-browse-sheet>
    <div class="cbhead">
      <div class="cbtop">
        <button type="button" class="cbghost" data-browse-close${b.mk ? '' : ' data-esc'}>Cancel</button>
        <b id="cbtitle">Choose folder</b>
        ${mkBtn}
      </div>
      ${b.mkdir === false ? '<s class="cbnote">New folder needs a runner update (Usage → Machines → Update). Browsing works.</s>' : ''}
      <nav class="cbcrumbs" aria-label="Folder path" data-browse-crumbs>${crumbHtml || '<span class="cbcrumb cur">…</span>'}</nav>
      ${roots}
      <button type="button" class="cnew cbuse" data-browse-pick${canUse ? '' : ' disabled'} aria-label="Use this folder: ${esc(b.path || '')}">${svg('check')}<span>Use “${esc(here?.label || '…')}”</span></button>
      ${b.notice ? `<div class="cbok" role="status">${esc(b.notice)}</div>` : ''}
      ${b.error ? `<div class="cwarn" role="alert">Could not open this folder: ${esc(b.error)} <button type="button" class="cbghost" data-browse-go="${esc(b.path || '')}">Try again</button>${b.path ? ' <button type="button" class="cbghost" data-browse-go="">Go home</button>' : ''}</div>` : ''}
      ${mk}
      ${(b.dirs || []).length > 1 || b.filter ? `<input type="search" class="cbfilter" data-browse-filter placeholder="Filter ${(b.dirs || []).length}${b.truncated ? '+' : ''} folders" aria-label="Filter folders" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(b.filter || '')}">` : ''}
      ${b.loading && (b.dirs || []).length ? '<s class="cbnote" role="status">Loading…</s>' : ''}
    </div>
    <div class="cbrows" role="list" aria-label="Folders" aria-busy="${busy ? 'true' : 'false'}" data-browse-rows>${browseRowsHtml(b, projects)}</div>
  </div>`;
}

export function newProjectHtml(ov, form = {}, st = {}, browse = null) {
  const back = `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button><b>New project</b></div>`;
  const runners = (ov?.runners || []).filter((r) => r.online);
  if (!runners.length) return `${back}<p class="empty">No machine is online.</p>`;
  const r = runners.find((x) => x.id === form.runner) || runners.find(canAddProject) || runners[0];
  const ok = canAddProject(r);
  const hint = folderHint(r);
  const canB = canBrowse(r);
  return `${back}
    <form class="cform cnewproj" data-form="newproj">
      ${runners.length > 1 ? `<label>Machine<select name="runner">${runners.map((x) => `<option value="${esc(x.id)}"${x.id === r.id ? ' selected' : ''}>${esc(machineName(x, ov))}</option>`).join('')}</select></label>` : `<input type="hidden" name="runner" value="${esc(r.id)}">`}
      ${ok ? '' : `<div class="cwarn">${esc(machineName(r, ov))}'s runner needs an update before it can add projects (Usage → Machines → Update).</div>`}
      <label>Name<input name="name" type="text" maxlength="60" autocomplete="off" autocapitalize="words" required value="${esc(form.name || '')}" placeholder="Garden planner"></label>
      <label>Folder<input name="path" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" required value="${esc(form.path || '')}"${hint ? ` placeholder="${esc(hint)}"` : ''}><s>An existing folder on ${esc(machineName(r, ov))}, under its user's home. Running sessions are not touched.</s></label>
      <button type="button" class="cbbtn" data-browse-open${canB ? '' : ' disabled'}>${svg('folder')}Browse folders…</button>${canB ? '' : `<s class="cbnote">Browse needs a runner update (Usage → Machines → Update); type the folder instead.</s>`}
      ${canB && browse && browse.runner === r.id ? browseHtml({ ...browse, mkdir: canMkdir(r) }, r.projects || []) : ''}
      ${st.error ? `<div class="cwarn" role="alert">Not added: ${esc(st.error)}</div>` : ''}
      <button class="cnew" type="submit"${ok && !st.busy ? '' : ' disabled'}>${st.busy ? 'Adding…' : 'Add project'}</button>
      ${(r.projects || []).length ? `<div class="cfl">Already on ${esc(machineName(r, ov))}</div><div class="cchips">${r.projects.map((p) => `<div class="cchip"><span><b>${esc(p.name)}</b><s>${esc(p.path)}</s></span></div>`).join('')}</div>` : ''}
    </form>`;
}

/** A session Devon can hand off from its page: not a worker, not a writer, not already moved. */
export const handoffable = (s) => !!s && !s.parent_id && !s.moved_to && s.kind !== 'handoff_writer' && s.status !== 'fault';

/** A session Devon can archive from its page: a top session (a worker goes with its manager), not already archived, not a writer. */
export const archivable = (s) => !!s && !s.parent_id && !s.archived && s.kind !== 'handoff_writer';

/** The header's status word. Running is "Working": it is what Devon sees it doing. */
const HEAD_WORD = { starting: 'Starting', running: 'Working', waiting: 'Needs you', idle: 'Ready', done: 'Done', error: 'Error', fault: 'Stopped', lost: 'Session ended' };

/** A slim header: back, the title, one status line, and ⋯ (model, mode, context, Hand off, Archive: session-sheet.js). */
export function sessionHeadHtml(s, ov, online) {
  const [, cls] = STATUS[s.status] || [s.status, 'idle'];
  const acct = s.account;
  const down = !!runnerOf(ov, s.runner) && !runnerOf(ov, s.runner).online;
  const crew = s.role === 'manager' && !s.parent_id ? (ov?.sessions || []).filter((x) => x.parent_id && x.root_id === s.id).map((x) => (down ? { ...x, runner_offline: true } : x)) : [];
  const line = [idleCrewLine(s, crew) || staleCrewLine(s, crew, machineOf(ov, s.runner, s.machine)) || HEAD_WORD[s.status] || s.status, machineOf(ov, s.runner, s.machine), s.parent_id ? `${s.project} team` : acct ? accountLabel(acct) : ''].filter(Boolean).map(esc).join(' · ');
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}</button>
      <span class="chead-t"><b${s.parent_id ? '' : ' data-rename'}>${esc(s.title)}</b><s><i class="cst ${cls}"></i>${line}${online ? '' : ` · <em class="coff">${esc(offlineKind(runnerOf(ov, s.runner)).badge)}</em>`}</s></span>
      ${s.parent_id ? '' : '<button class="cmore" data-ssheet type="button" aria-label="Session options" aria-haspopup="dialog">\u22ef</button>'}</div>
    ${resumeBannerHtml(s)}
    ${s.status === 'fault' ? faultHtml(s.fault, { worker: !!s.parent_id }) : ''}
    ${!online ? `<div class="cwarn">${esc(offlineKind(runnerOf(ov, s.runner), machineOf(ov, s.runner, s.machine)).note)}</div>` : ''}`;
}

export const MAX_IMAGES = 6;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const HEIC_RE = /\.(heic|heif)$/i;
const IMG_EXT_RE = /\.(png|jpe?g|webp|gif|heic|heif)$/i;

/** What to do with one picked/pasted/dropped file: 'image' (re-encode to JPEG),
 *  'gif' (sent as is), 'file' (any other attachment) or {error} (say why). */
export function attachVerdict(f, imagesSoFar = 0) {
  const type = f.type || '';
  const isImg = /^image\//.test(type) || (!type && IMG_EXT_RE.test(f.name || ''));
  if (!isImg) return 'file';
  if (imagesSoFar >= MAX_IMAGES) return { error: `Only ${MAX_IMAGES} images per message; skipped ${f.name || 'an image'}.` };
  if (type === 'image/gif') return f.size > 4.5e6 ? { error: `${f.name || 'That GIF'} is over 4.5 MB, so it was not attached.` } : 'gif';
  if (/^image\/(png|jpeg|webp|heic|heif)$/.test(type) || (!type && IMG_EXT_RE.test(f.name || ''))) return 'image';
  return { error: `${f.name || 'That image'} is a ${type.replace('image/', '').toUpperCase()} image, which Claude cannot read. Use PNG, JPEG, WebP or GIF.` };
}
export const isHeic = (f) => /^image\/hei[cf]$/.test(f.type || '') || HEIC_RE.test(f.name || '');

/**
 * `notice`: one quiet line above the input (a terminal session about to be
 * continued). `lock`: the input is off, and this line says why (watch-only).
 * `queue`: a casa session whose machine is offline still takes a message
 * (held by casa and delivered when it is back); attachments stay off.
 * `fault`: a chat that could not start still takes a message, which retries it.
 */
export function composerModel({ online, status, lock = null, queue = false, fault = null } = {}) {
  const retry = status === 'fault' && faultInfo(fault).retry;
  const busy = ['running', 'starting', 'waiting'].includes(status);
  const blocked = (!online && !queue) || (status === 'fault' && !retry) || !!lock;
  const noAttach = blocked || !online;
  const placeholder = blocked ? (status === 'fault' ? 'Start a new session' : lock && online ? 'Watch only' : 'Offline') : !online ? 'Offline: queued until it is back…' : retry ? 'Send your message again…' : busy ? 'Queue a follow-up…' : 'Reply to Claude…';
  return { busy, blocked, noAttach, placeholder };
}

/** `sending`: a send is in flight; the button says so instead of looking dead. */
export function composerHtml({ online, status, draft = {}, commands = [], slash = null, notice = null, lock = null, chips: qchips = '', queue = false, sending = false, fault = null } = {}) {
  const { busy, blocked, noAttach, placeholder } = composerModel({ online, status, lock, queue, fault });
  const imgs = draft.images || [];
  const strip = imgs.length || draft.busy
    ? `<div class="cthumbs" aria-label="Pending images">${imgs.map((im, n) => `<span class="cthumb" data-rm-img="${n}"><img src="${esc(im.preview)}" alt="Image ${n + 1}"><button type="button" class="cx" aria-label="Remove image ${n + 1}">${svg('close')}</button></span>`).join('')}${draft.busy ? '<span class="cthumb busy" aria-label="Reading image">…</span>' : ''}<span class="cthumbn">${imgs.length}/${MAX_IMAGES}</span></div>`
    : '';
  const chips = (draft.files || []).map((f, n) => `<span class="chipf" data-rm-file="${n}">${svg('attach_file')}${esc(f.name)}${svg('close')}</span>`).join('');
  const menu = slash != null ? commands.filter((c) => c.name.toLowerCase().startsWith(slash.toLowerCase())).slice(0, 8) : [];
  return `<div class="ccomp${blocked ? ' off' : ''}">
    ${menu.length ? `<div class="cslash">${menu.map((c) => `<button type="button" data-cmd="${esc(c.name)}"><b>/${esc(c.name)}</b><s>${esc(c.description)}</s></button>`).join('')}</div>` : ''}
    ${lock ? `<p class="cnote lock">${svg('visibility')}<span>${esc(lock)}</span></p>` : notice ? `<p class="cnote">${svg('terminal')}<span>${esc(notice)}</span></p>` : ''}
    ${draft.note ? `<p class="cnote warn" role="alert">${svg('error')}<span>${esc(draft.note)}</span></p>` : ''}
    ${qchips}
    ${strip}
    ${chips ? `<div class="cchipsrow">${chips}</div>` : ''}
    <div class="crowin">
      <label class="cattach${noAttach ? ' off' : ''}">${svg('attach_file')}<input type="file" multiple data-attach${noAttach ? ' disabled' : ''}></label>
      <textarea rows="1" data-input placeholder="${placeholder}"${blocked ? ' disabled' : ''}>${esc(draft.text || '')}</textarea>
      ${busy && !blocked ? `<button type="button" class="cstop" data-stop aria-label="Interrupt">${svg('stop')}</button>` : ''}
      <button type="button" class="csend${sending ? ' sending' : ''}" data-send aria-label="${sending ? 'Sending' : 'Send'}"${sending ? ' aria-busy="true"' : ''}${blocked ? ' disabled' : ''}>${svg('arrow_upward')}</button>
    </div>
  </div>`;
}

/** A session found on a machine, as the page shows it: before its read, failed, live, offline or resumable. */
export function extViewState(x, online = true) {
  if (!x) return 'loading';
  if (x.error) return 'error';
  if (x.live) return 'live';
  return online ? 'resumable' : 'offline';
}

/** What the composer says and allows for each of those. Fails closed until the read is in. */
export function extComposer(state, machine, x = null) {
  if (state === 'resumable') return { notice: 'Continuing a session started in the terminal' };
  if (state === 'live') return { lock: `Still running in a terminal on ${machine}, so this is watch-only. Reply there, or here once it stops.` };
  if (state === 'offline') return { lock: `${machine} is offline. Nothing can be sent until it is back.` };
  if (state === 'error') return { lock: `Could not read it: ${x?.error || 'unknown error'}` };
  return { lock: 'Checking whether it is still running…' };
}

export function extHeadHtml({ runner, item = null, state, ov }) {
  const sub = [item?.project, machineOf(ov, runner)].filter(Boolean).map(esc).join(' · ');
  const tag = state === 'live' ? '<span class="cbadge run">In terminal</span>' : state === 'offline' ? '<span class="cbadge off">Offline</span>' : '';
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}</button><span class="chead-t"><b>${esc(item?.title || 'Terminal session')}</b><s>${sub}</s></span>${tag}<button class="cmore" data-ssheet type="button" aria-label="Session options" aria-haspopup="dialog">\u22ef</button></div>`;
}
