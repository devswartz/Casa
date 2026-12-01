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
import { svg } from './icons.js?v=22';
import { esc } from './parts.js?v=22';

export const MODES = [
  ['default', 'Ask'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan'], ['bypassPermissions', 'Bypass'],
];
const modeLabel = (m) => (MODES.find(([k]) => k === m) || [m, m])[1];

const STATUS = {
  starting: ['Starting', 'run'], running: ['Running', 'run'], waiting: ['Waiting for you', 'wait'],
  idle: ['Ready', 'ok'], done: ['Done', 'ok'], error: ['Error', 'bad'], fault: ['Stopped: billing guard', 'bad'],
  lost: ['Lost', 'bad'],
};
export function badge(status, online = true) {
  const [label, cls] = STATUS[status] || [status, 'idle'];
  // (fault = a billing guard tripped: an API key, the wrong credential, or paid overage)
  return `<span class="cbadge ${cls}">${esc(label)}</span>${online ? '' : '<span class="cbadge off">Offline</span>'}`;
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
    default: return '';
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
  return { top, tools, results, kids, todos, asked, stale };
}

function itemHtml(ev, log, now) {
  const e = ev.e;
  switch (e.k) {
    case 'user': {
      const imgs = (e.images_meta || []).filter(Boolean).map((f) => `<img src="${esc(f.url)}" alt="">`).join('');
      const files = (e.files || []).map((p) => `<span class="chipf">${svg('attach_file')}${esc(base(p))}</span>`).join('');
      return `<div class="cuser">${imgs ? `<div class="cimgs">${imgs}</div>` : ''}${e.text ? `<div class="cbub">${esc(e.text)}</div>` : ''}${files ? `<div class="cfiles">${files}</div>` : ''}</div>`;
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
    case 'limit': {
      const i = e.info || {};
      if (i.status === 'allowed' && !(i.utilization >= 0.75)) return '';
      return `<div class="cline ${i.status === 'rejected' ? 'bad' : 'warn'}">Subscription limit${i.type ? ` (${esc(String(i.type).replace(/_/g, ' '))})` : ''}: ${esc(i.status)}${i.utilization != null ? ` · ${Math.round(i.utilization * 100)}% used` : ''}${i.resetsAt ? ` · resets ${new Date(i.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}</div>`;
    }
    case 'fault':
      return `<div class="cfault"><b>Stopped by the billing guard</b><p>${esc(e.code)}: ${esc(e.detail)}</p></div>`;
    case 'note': return `<div class="cline${e.level === 'error' ? ' bad' : e.level === 'warn' ? ' warn' : ''}">${esc(e.text)}</div>`;
    default: return '';
  }
}

export function logHtml(events, now = Date.now()) {
  const log = buildLog(events);
  return log.top.map((ev) => itemHtml(ev, log, now)).filter(Boolean).join('');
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
    <div class="cacts${a.canAlways ? ' three' : ''}"><button type="button" class="no" data-act="deny">Deny</button><button type="button" class="yes" data-act="allow">Allow</button>${a.canAlways ? '<button type="button" class="yes alt" data-act="allow-always">Always this session</button>' : ''}</div>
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

// ------------------------------------------------------------------- pages ---
const runnerOf = (ov, id) => (ov?.runners || []).find((r) => r.id === id) || null;

export function sessionRowHtml(s, ov, now = Date.now()) {
  const r = runnerOf(ov, s.runner);
  return `<button class="crow ${esc(s.status)}" data-sid="${esc(s.id)}" type="button">
    <span class="crow-t"><b>${esc(s.title)}</b>${badge(s.status, !!r?.online)}</span>
    <span class="crow-s">${esc(s.machine)} · ${esc(s.account)}${s.model ? ` · ${esc(s.model)}` : ''} · ${esc(ago(s.last_activity, now))}${s.pending ? ` · <em>${s.pending} waiting</em>` : ''}</span>
  </button>`;
}

/**
 * A collapsible group on the list page. The header is a real <button>, so a tap,
 * Enter or Space toggles it; `aria-expanded` and the chevron show the state.
 * `load` makes the header fetch first (Elsewhere, before its first open).
 */
export function groupHtml({ key, icon, title, note = '', body = '', open = true, cls = '', load = null }) {
  const act = load ? `data-ext="${esc(load)}"` : `data-group="${esc(key)}"`;
  return `<section class="cgroup${cls ? ` ${cls}` : ''}${open ? '' : ' shut'}"><h3><button class="cgh" type="button" ${act} aria-expanded="${open}">${svg(icon)}${title}<s>${note}</s><i class="cchev">${svg('chevron_right')}</i></button></h3><div class="cgb"${open ? '' : ' hidden'}>${body}</div></section>`;
}

/** `closed[key]` = the viewer collapsed that group; app.js keeps it across the 20 s refresh. */
export function listHtml(ov, ext = {}, now = Date.now(), closed = {}) {
  if (!ov) return '<p class="empty">loading…</p>';
  const sessions = ov.sessions || [];
  const waiting = sessions.filter((s) => s.status === 'waiting').length;
  const running = sessions.filter((s) => ['running', 'starting'].includes(s.status)).length;
  const faulted = (ov.runners || []).filter((r) => r.fault).length + sessions.filter((s) => s.status === 'fault').length;
  const offline = (ov.runners || []).filter((r) => !r.online).length;
  const head = faulted ? ['bad', `${faulted} billing-guard fault${faulted === 1 ? '' : 's'}`]
    : waiting ? ['warn', `${waiting} waiting for you`]
    : running ? ['ok', `${running} running`]
    : offline === (ov.runners || []).length ? ['bad', 'No runner is online']
    : ['ok', 'Ready'];

  const runners = (ov.runners || []).map((r) => `<div class="crun ${r.fault ? 'bad' : r.online ? 'ok' : 'idle'}"><i class="pdot"></i>
    <span><b>${esc(r.machine || r.id)}</b><s>${esc(r.account)}${r.online ? '' : ` · offline${r.last_seen ? ` since ${esc(ago(r.last_seen, now))}` : ''}`}</s>
    ${usageLine(r.usage, now) ? `<s class="cuse">${usageLine(r.usage, now)}</s>` : ''}
    ${r.fault ? `<em>${esc(r.fault.code)}: ${esc(r.fault.detail)}</em>` : ''}</span></div>`).join('');

  const warn = [];
  for (const x of ov.rejected || []) warn.push(`Refused a runner${x.claimed ? ` claiming to be <b>${esc(x.claimed)}</b>` : ''}: ${esc(x.reason)} · ${esc(ago(x.at, now))}`);
  if (ov.push && !ov.push.configured) warn.push('Push is not configured, so you will not be told when a session needs you.');
  if (ov.push?.last_error) warn.push(`Last push failed: ${esc(ov.push.last_error)}`);
  if (ov.files === false) warn.push('CASA_SIGNING_SECRET is unset, so images and files cannot be shown.');

  const groups = new Map();
  for (const s of sessions) {
    if (!groups.has(s.project)) groups.set(s.project, []);
    groups.get(s.project).push(s);
  }
  const grouped = [...groups.entries()].map(([p, list]) => groupHtml({
    key: `p:${p}`, icon: 'deployed_code', title: esc(p), note: list.length, open: !closed[`p:${p}`],
    body: list.map((s) => sessionRowHtml(s, ov, now)).join(''),
  })).join('');

  const extHtml = (ov.runners || []).filter((r) => r.online).map((r) => {
    const x = ext[r.id];
    const g = { key: `ext:${r.id}`, icon: 'terminal', title: `Elsewhere on ${esc(r.machine || r.id)}`, note: 'read-only', cls: 'ext' };
    if (!x) return groupHtml({ ...g, open: false, load: r.id });
    if (x.error) return groupHtml({ ...g, open: !closed[g.key], body: `<p class="cline bad">${esc(x.error)}</p>` });
    if (x.loading) return groupHtml({ ...g, body: '<p class="empty">looking…</p>' });
    return groupHtml({ ...g, open: !closed[g.key], body: x.sessions.length ? x.sessions.map((s) =>
      `<button class="crow ext" data-ext-open="${esc(r.id)}/${esc(s.id)}" data-cwd="${esc(s.cwd || '')}" type="button"><span class="crow-t"><b>${esc(s.title)}</b>${s.live ? '<span class="cbadge run">Live elsewhere</span>' : '<span class="cbadge idle">Not controllable</span>'}</span>
      <span class="crow-s">${esc(s.cwd || '')} · ${esc(ago(s.last, now))}${s.where ? ` · ${esc(s.where)}` : ''}</span></button>`).join('') : '<p class="empty">None.</p>' });
  }).join('');

  return `<div class="labhd ${head[0]}"><i></i><b>${esc(head[1])}</b><s>Claude Code</s></div>
    <div class="cruns">${runners || '<p class="empty">No runners configured.</p>'}</div>
    ${warn.map((w) => `<div class="cwarn">${w}</div>`).join('')}
    <button class="cnew" data-new type="button"${(ov.runners || []).some((r) => r.online && !r.fault) ? '' : ' disabled'}>${svg('add')}New session</button>
    ${grouped || '<p class="empty">No sessions yet.</p>'}
    ${extHtml}`;
}

export function newHtml(ov, form = {}) {
  const runners = (ov?.runners || []).filter((r) => r.online && !r.fault);
  if (!runners.length) return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button><b>New session</b></div><p class="empty">No runner is online.</p>`;
  const r = runners.find((x) => x.id === form.runner) || runners[0];
  const project = form.project && r.projects.some((p) => p.name === form.project) ? form.project : r.projects[0]?.name;
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button><b>New session</b></div>
    <form class="cform" data-form="new">
      ${runners.length > 1 ? `<label>Machine<select name="runner">${runners.map((x) => `<option value="${esc(x.id)}"${x.id === r.id ? ' selected' : ''}>${esc(x.machine)} · ${esc(x.account)}</option>`).join('')}</select></label>` : `<input type="hidden" name="runner" value="${esc(r.id)}">`}
      <div class="cfl">Project</div>
      <div class="cchips">${r.projects.map((p) => `<label class="cchip"><input type="radio" name="project" value="${esc(p.name)}"${p.name === project ? ' checked' : ''}><span><b>${esc(p.name)}</b><s>${esc(p.path)}</s></span></label>`).join('')}</div>
      <div class="cpair">
        <label>Model<select name="model"><option value="">Default</option>${(r.models || []).filter((m) => m.value !== 'default').map((m) => `<option value="${esc(m.value)}"${m.value === form.model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
        <label>Permissions<select name="mode">${MODES.map(([k, l]) => `<option value="${k}"${k === (form.mode || 'default') ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
      <p class="cfoot">${esc(r.machine)} · ${esc(r.account)} subscription</p>
    </form>`;
}

export function sessionHeadHtml(s, ov, online) {
  const r = runnerOf(ov, s.runner);
  const models = r?.models || [];
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button>
      <span class="chead-t"><b data-rename>${esc(s.title)}</b><s>${esc(s.project)} · ${esc(s.machine)} · ${esc(s.account)}</s></span>${badge(s.status, online)}</div>
    <div class="cctl">
      <select data-ctl="mode" aria-label="Permission mode">${MODES.map(([k, l]) => `<option value="${k}"${k === s.mode ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <select data-ctl="model" aria-label="Model"${online ? '' : ' disabled'}><option value="">${esc(s.model || 'Default model')}</option>${models.filter((m) => m.value !== 'default' && m.value !== s.model).map((m) => `<option value="${esc(m.value)}">${esc(m.label)}</option>`).join('')}</select>
      <span class="cusage">${s.tokens_out ? `${tokens(s.tokens_in)} in · ${tokens(s.tokens_out)} out` : ''}</span>
    </div>
    ${s.status === 'fault' ? `<div class="cfault"><b>Stopped by the billing guard</b><p>${esc(s.fault || '')}</p></div>` : ''}
    ${usageLine(r?.usage) ? `<div class="cline meta">${usageLine(r.usage)}</div>` : ''}
    ${!online ? `<div class="cwarn">${esc(s.machine)} is offline. The history is here; nothing can be sent until it is back.</div>` : ''}`;
}

export function composerHtml({ online, status, draft = {}, commands = [], slash = null } = {}) {
  const busy = ['running', 'starting', 'waiting'].includes(status);
  const blocked = !online || status === 'fault';
  const chips = [...(draft.images || []).map((im, n) => `<span class="chipf img" data-rm-img="${n}"><img src="${esc(im.preview)}" alt="">${svg('close')}</span>`),
    ...(draft.files || []).map((f, n) => `<span class="chipf" data-rm-file="${n}">${svg('attach_file')}${esc(f.name)}${svg('close')}</span>`)].join('');
  const menu = slash != null ? commands.filter((c) => c.name.toLowerCase().startsWith(slash.toLowerCase())).slice(0, 8) : [];
  return `<div class="ccomp${blocked ? ' off' : ''}">
    ${menu.length ? `<div class="cslash">${menu.map((c) => `<button type="button" data-cmd="${esc(c.name)}"><b>/${esc(c.name)}</b><s>${esc(c.description)}</s></button>`).join('')}</div>` : ''}
    ${chips ? `<div class="cchipsrow">${chips}</div>` : ''}
    <div class="crowin">
      <label class="cattach${blocked ? ' off' : ''}">${svg('attach_file')}<input type="file" multiple data-attach${blocked ? ' disabled' : ''}></label>
      <textarea rows="1" data-input placeholder="${blocked ? (status === 'fault' ? 'Start a new session' : 'Offline') : busy ? 'Queue a follow-up…' : 'Reply to Claude…'}"${blocked ? ' disabled' : ''}>${esc(draft.text || '')}</textarea>
      ${busy && !blocked ? `<button type="button" class="cstop" data-stop aria-label="Interrupt">${svg('stop')}</button>` : ''}
      <button type="button" class="csend" data-send aria-label="Send"${blocked ? ' disabled' : ''}>${svg('arrow_upward')}</button>
    </div>
  </div>`;
}

export function extHtml(runner, id, x) {
  const head = `<div class="chead"><button class="back" data-back type="button" aria-label="Back to sessions">${svg('chevron_left')}<span>Sessions</span></button><span class="chead-t"><b>Not started here</b><s>${esc(runner)} · read-only</s></span></div>`;
  if (!x) return `${head}<p class="empty">loading…</p>`;
  if (x.error) return `${head}<div class="cwarn">${esc(x.error)}</div>`;
  const take = x.live
    ? `<div class="cwarn">This session may still be live elsewhere (${esc(x.why || 'recent activity')}). It can only be watched, not taken over.</div>`
    : '<button class="cnew" data-takeover type="button">Take over this session</button>';
  return `${head}${take}<div class="clog">${logHtml((x.events || []).map((e, n) => ({ seq: n + 1, e })))}</div>`;
}
