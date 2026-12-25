/*
 * The Terminals page (#claude/terminals): the sessions casa did NOT start.
 *
 *   Live now · Idle in terminal · Today · Scripts & probes · Earlier
 *
 * Pure functions from the merged session list to a model and then to HTML, so
 * the live page, the tests and the design renders draw the same thing. No
 * import from claude-view.js on purpose: the list assembly will import THIS
 * module, and a cycle between them is not worth the helpers it would save.
 *
 * Rules kept here:
 *   - A live session is never archivable here (never a second writer, never a
 *     hidden one that is still running). It sits in Live now, no swipe.
 *   - A chain (a hand-off or manager rotation `continued_from` another) shows
 *     as its NEWEST member with "+N earlier"; archiving that row archives the
 *     whole chain, and says so.
 *   - `headless` is true / false / null (unknown: an older runner, or an
 *     unreadable transcript). Unknown counts as a chat — shown, not hidden.
 */
import { esc } from './parts.js?v=134';

const DAY = 86_400_000;
export const SCRIPTS_PREVIEW = 2;
export const TODAY_PREVIEW = 5;

const startOfDay = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** today / yesterday / week / older, for the Earlier sub-lines. */
export function bucket(ms, now = Date.now()) {
  const t = startOfDay(now);
  if (ms >= t) return 'today';
  if (ms >= t - DAY) return 'yesterday';
  if (ms >= t - 6 * DAY) return 'week';
  return 'older';
}
const BUCKET_LABEL = { yesterday: 'Yesterday', week: 'This week', older: 'Older' };

/**
 * Folds continuation chains. `items` are `kind:'ext'` rows. A row whose
 * `continued_from` names another row in the SAME set joins that row's chain.
 * Returns the chain heads (newest member) with `folded` = the older members.
 */
export function foldChains(items) {
  const byId = new Map(items.map((i) => [`${i.runner}/${i.id}`, i]));
  const parent = new Map();
  const find = (k) => { let r = k; while (parent.has(r)) r = parent.get(r); return r; };
  for (const i of items) {
    const from = i.continued_from ? `${i.runner}/${i.continued_from}` : null;
    if (from && byId.has(from) && from !== `${i.runner}/${i.id}`) {
      const a = find(`${i.runner}/${i.id}`);
      const b = find(from);
      if (a !== b) parent.set(a, b);
    }
  }
  const chains = new Map();
  for (const i of items) {
    const root = find(`${i.runner}/${i.id}`);
    chains.set(root, [...(chains.get(root) || []), i]);
  }
  return [...chains.values()].map((members) => {
    const sorted = members.slice().sort((a, b) => (b.last || 0) - (a.last || 0));
    const [head, ...folded] = sorted;
    // Live anywhere in the chain keeps the whole chain out of reach.
    const live = sorted.some((m) => m.state === 'live');
    const idle = !live && sorted.some((m) => m.state === 'idle');
    return { ...head, state: live ? 'live' : idle ? 'idle' : head.state, folded };
  });
}

/**
 * The page's data.
 * @param {object[]} items   mergeSessions(...) rows (any kind; only 'ext' is used)
 * @param {{machine?: string, now?: number}} o   machine: a runner id or 'all'
 */
export function terminalsModel(items, { machine = 'all', now = Date.now() } = {}) {
  const ext = items.filter((i) => i.kind === 'ext' && (machine === 'all' || i.runner === machine));
  const rows = foldChains(ext).sort((a, b) => (b.last || 0) - (a.last || 0));
  const live = rows.filter((r) => r.state === 'live');
  // Idle in terminal: a process still holds it but nothing was written for a while. Watch-only like live, never archivable.
  const idle = rows.filter((r) => r.state === 'idle');
  const rest = rows.filter((r) => r.state !== 'live' && r.state !== 'idle');
  const scripts = rest.filter((r) => r.headless === true);
  const chats = rest.filter((r) => r.headless !== true);
  const today = chats.filter((r) => bucket(r.last, now) === 'today');
  const earlier = { yesterday: [], week: [], older: [] };
  for (const r of chats) { const b = bucket(r.last, now); if (b !== 'today') earlier[b].push(r); }
  const earlierAll = [...earlier.yesterday, ...earlier.week, ...earlier.older];
  return { live, idle, today, scripts, earlier, earlierAll, total: rows.length, anyHeadlessKnown: ext.some((i) => i.headless === true || i.headless === false) };
}

/** Every transcript an "Archive" on these rows touches: the head and its folded chain. */
export function archiveItems(rows) {
  const out = [];
  for (const r of rows) if (r.state !== 'live' && r.state !== 'idle') for (const m of [r, ...(r.folded || [])]) out.push({ runner: m.runner, id: m.id, cwd: m.cwd || null, title: m.title || '(untitled)' });
  return out;
}

/** What the confirmation sheet says for an "Archive all". */
export function archiveAllCopy(label, rows, machineLabel) {
  const n = archiveItems(rows).length;
  return {
    title: `Archive ${n} ${label}?`,
    body: `${machineLabel === 'all' ? 'Both machines' : machineLabel}. They leave this list; Archive shows them and can bring each back. Nothing is deleted and no transcript is touched.${rows.some((r) => r.folded?.length) ? ' A row marked "earlier" archives together with its earlier runs.' : ''}`,
  };
}

// ------------------------------------------------------------------ html ---
const DOT = { live: 'run' };

/** "now" is never printed for a row: a live row shows how long ago its transcript last moved. */
export function whenAgo(ms, now = Date.now()) {
  const d = now - ms;
  if (!(ms > 0)) return '';
  if (d < 60_000) return 'just now';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < DAY) return `${Math.floor(d / 3_600_000)}h ago`;
  return `${Math.floor(d / DAY)}d ago`;
}

export function rowHtml(r, { now = Date.now(), machineName = (id) => id, ago = () => '', showMachine = true, wideWhen = false } = {}) {
  const live = r.state === 'live' || r.state === 'idle';
  const key = `${r.runner}/${r.id}`;
  const when = live ? whenAgo(r.last, now) : (bucket(r.last, now) === 'today' ? ago(r.last, now) : new Date(r.last).toLocaleDateString([], { month: 'short', day: 'numeric' }));
  const sub = [showMachine ? machineName(r.runner) : null, when].filter(Boolean).map(esc).join(' · ');
  const fold = r.folded?.length ? `<span class="tfold" data-term-fold="${esc(key)}">+${r.folded.length} earlier</span>` : '';
  const body = `<button class="tbody" type="button" data-ext-open="${esc(key)}"><span class="tdot ${DOT[r.state] || ''}"></span><b>${esc(r.title)}</b>${fold}<s>${sub}</s></button>`;
  if (live) return `<div class="trow live" data-term-row="${esc(key)}">${body}</div>`;
  return `<div class="trow" data-term-row="${esc(key)}" data-swipe="${esc(key)}"><span class="tgo" aria-hidden="true">Archive</span>${body}<button class="tx" type="button" data-term-archive="${esc(key)}" aria-label="Archive ${esc(r.title)}">×</button></div>`;
}

const more = (key, text) => `<button class="trow tmore" type="button" data-term-more="${esc(key)}">${esc(text)}</button>`;

function section({ title, count, action = '', body }) {
  return `<div class="tsec"><b>${esc(title)}</b><span>${count}</span>${action}</div><div class="term glass">${body}</div>`;
}

/**
 * @param {ReturnType<typeof terminalsModel>} m
 * @param {{ open?: Set<string>, machines?: {id:string,name:string}[], machine?: string, loading?: boolean, older?: boolean, error?: string|null,
 *           now?: number, machineName?: (id:string)=>string, ago?: (ms:number, now:number)=>string, archiveRow?: string }} o
 */
export function terminalsHtml(m, o = {}) {
  const open = o.open || new Set();
  const machine = o.machine || 'all';
  const rowOpts = { now: o.now, machineName: o.machineName, ago: o.ago, showMachine: machine === 'all' };
  const R = (r) => rowHtml(r, rowOpts);
  const archiveAll = (group) => `<button class="tall" type="button" data-term-all="${group}">Archive all</button>`;
  const segs = [{ id: 'all', name: 'Both' }, ...(o.machines || [])];
  const seg = (o.machines || []).length > 1
    ? `<div class="cseg" role="group" aria-label="Machine">${segs.map((s) => `<button type="button" data-term-machine="${esc(s.id)}" aria-pressed="${s.id === machine}">${esc(s.name)}</button>`).join('')}</div>` : '';
  const head = `<div class="chead tphead"><button class="back" data-back type="button" aria-label="Back to sessions"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg><span>Sessions</span></button><span class="chead-t"><b>In terminals</b><s>Sessions casa did not start</s></span>${seg}</div>`;

  let out = head;
  if (o.error) out += `<p class="terr" role="alert">Could not list terminal sessions: ${esc(o.error)}</p>`;
  if (!m.total && !o.loading && !o.error) out += '<p class="empty">No terminal sessions.</p>';
  if (!m.total && o.loading) out += '<p class="empty">Loading…</p>';

  if (m.live.length) out += section({ title: 'Live now', count: m.live.length, body: m.live.map(R).join('') });

  if (m.idle.length) out += section({ title: 'Idle in terminal', count: m.idle.length, body: m.idle.map(R).join('') }) + '<p class="tnote">A claude process is still open in each, but nothing has been written for a while. Watch only; casa never writes into them.</p>';

  if (m.today.length) {
    const all = open.has('today') || m.today.length <= TODAY_PREVIEW + 1;
    const shown = all ? m.today : m.today.slice(0, TODAY_PREVIEW);
    out += section({ title: 'Today', count: m.today.length, action: archiveAll('today'),
      body: shown.map(R).join('') + (all ? '' : more('today', `${m.today.length - TODAY_PREVIEW} more today`)) });
  }

  if (m.scripts.length) {
    const all = open.has('scripts');
    const shown = all ? m.scripts : m.scripts.slice(0, SCRIPTS_PREVIEW);
    out += section({ title: 'Scripts & probes', count: m.scripts.length, action: archiveAll('scripts'),
      body: shown.map(R).join('') + (all ? more('scripts', 'Show fewer') : (m.scripts.length > SCRIPTS_PREVIEW ? more('scripts', `${m.scripts.length - SCRIPTS_PREVIEW} more · started by claude -p`) : '')) });
  }

  if (m.earlierAll.length) {
    const body = ['yesterday', 'week', 'older'].filter((b) => m.earlier[b].length).map((b) => {
      const rows = m.earlier[b];
      const isOpen = open.has(`e:${b}`);
      return more(`e:${b}`, `${BUCKET_LABEL[b]} ${rows.length}${isOpen ? ' · hide' : ''}`) + (isOpen ? rows.map(R).join('') : '');
    }).join('');
    out += section({ title: 'Earlier', count: m.earlierAll.length, action: archiveAll('earlier'), body });
  }

  if (o.older) out += `<button class="tload" type="button" data-term-older>${o.loading ? 'Loading…' : 'Load older sessions'}</button>`;
  if (m.total) out += '<p class="tnote">Swipe a row left to archive it (or tap × on a computer). Archived ones live under Archive.</p>';
  return `<div class="tpage">${out}</div>`;
}

// ----------------------------------------------------------------- swipe ---
export const SWIPE_COMMIT = 96;

/**
 * Swipe-left-to-archive on `[data-swipe]` rows inside `root`. One delegated
 * pointer handler: a mostly-horizontal drag past SWIPE_COMMIT px commits, a
 * shorter one springs back, and a vertical drag is the page scrolling (the
 * row's `touch-action: pan-y` leaves it to the browser). A drag is never also
 * a click. Returns an unwire function.
 * @param {HTMLElement} root
 * @param {(key: string) => void} onArchive   key is "<runner>/<id>"
 */
export function wireSwipe(root, onArchive) {
  let d = null;
  const reset = (row) => { row.style.transform = ''; row.classList.remove('dragging', 'armed'); };
  const down = (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    const row = ev.target.closest?.('[data-swipe]');
    if (!row || ev.target.closest('[data-term-archive]')) return;
    d = { row, x: ev.clientX, y: ev.clientY, dx: 0, lock: null, id: ev.pointerId };
  };
  const move = (ev) => {
    if (!d || ev.pointerId !== d.id) return;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    if (d.lock === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) d.lock = Math.abs(dx) > Math.abs(dy) * 1.4 && dx < 0 ? 'x' : 'y';
    if (d.lock !== 'x') return;
    d.dx = Math.min(0, dx);
    if (!d.row.classList.contains('dragging')) { d.row.classList.add('dragging'); d.row.setPointerCapture?.(ev.pointerId); }
    d.row.style.transform = `translateX(${d.dx}px)`;
    d.row.classList.toggle('armed', d.dx <= -SWIPE_COMMIT);
  };
  const end = (ev) => {
    if (!d || ev.pointerId !== d.id) return;
    const { row, dx, lock } = d;
    d = null;
    if (lock !== 'x') return;
    const commit = dx <= -SWIPE_COMMIT && ev.type !== 'pointercancel';
    // The click that follows a drag must not open the session.
    const eat = (c) => { c.stopPropagation(); c.preventDefault(); };
    row.addEventListener('click', eat, true);
    setTimeout(() => row.removeEventListener('click', eat, true), 60);
    if (commit) { row.style.transform = 'translateX(-110%)'; row.classList.add('gone'); onArchive(row.dataset.swipe); } else reset(row);
  };
  root.addEventListener('pointerdown', down);
  root.addEventListener('pointermove', move);
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);
  return () => { root.removeEventListener('pointerdown', down); root.removeEventListener('pointermove', move); root.removeEventListener('pointerup', end); root.removeEventListener('pointercancel', end); };
}
