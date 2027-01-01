/*
 * Kitchen (#kitchen, its own tab): the household's recipes, shopping list and week
 * plan. One shared set for Devon and Vida; favourites are each person's own.
 * Design and API: docs/kitchen.md. Server: src/kitchen-routes.ts.
 *
 *   #kitchen              recipes (search, favourites, tags) and Add recipe
 *   #kitchen/r/<id>       one recipe (scale servings, pick ingredients for the
 *                         list in a sheet (kitchen-pick.js), plan it)
 *   #kitchen/edit/<id>    edit; #kitchen/edit/new the draft Add recipe read
 *   #kitchen/add[?url=&text=&title=&photo=1|image=<id>&share=<id>]
 *                         Add recipe: one box for a link or text, one photo
 *                         or file (image, PDF, text, or a Crouton export,
 *                         which shows its import preview here), one submit.
 *                         The share sheet (manifest
 *                         share_target → /share/kitchen) and Shortcuts land
 *                         here with the shared link, which is read at once.
 *                         The CasaHub share extension adds image=<id>: the
 *                         photo comes over the shell's `sharedImage` bridge
 *                         (docs/ops/ios-share-extension.md).
 *   #kitchen/shop         the shopping list: a tab per store (a store is just
 *                         a name) plus Anywhere, with estimated totals; an
 *                         item goes where a person puts it (move it, or also
 *                         put it on another store's list: each entry is
 *                         ticked off on its own); new items of the same kind
 *                         follow; a "check these" card for items the
 *                         catalogue could not place (Claude only suggests),
 *                         per-row product / price per unit, prices,
 *                         history; a plain warning only when the Alexa
 *                         mirror (always on) is genuinely stuck
 *   #kitchen/plan         the week plan
 *   #kitchen/receipts     receipts: add, review, confirm (receipts-view.js, docs/receipts.md)
 *
 * FAILS VISIBLY: every failed call shows casa's reason in plain words (import
 * says why a page or photo could not be read); nothing is ever an empty list
 * standing in for an error.
 */
import { esc } from './parts.js?v=149';
import { svg } from './icons.js?v=149';
import { createReceipts } from './receipts-view.js?v=149';
import { openLightbox } from './kitchen-lightbox.js?v=149';
import { openPicker, lineHtml } from './kitchen-pick.js?v=149';
import { createShare } from './kitchen-share.js?v=149';

/** 1.5 → "1 ½", 0.333 → "⅓" (the server's formatQty, with glyphs). */
export function fmtQty(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '';
  n = Number(n);
  const whole = Math.floor(n + 1e-9);
  const frac = n - whole;
  const fr = [[0, ''], [1 / 8, '⅛'], [1 / 4, '¼'], [1 / 3, '⅓'], [3 / 8, '⅜'], [1 / 2, '½'], [5 / 8, '⅝'], [2 / 3, '⅔'], [3 / 4, '¾'], [7 / 8, '⅞'], [1, '']];
  for (const [v, s] of fr) {
    if (Math.abs(frac - v) < 0.02) {
      const w = v === 1 ? whole + 1 : whole;
      if (!s) return String(w);
      return w ? `${w} ${s}` : s;
    }
  }
  return String(Math.round(n * 100) / 100);
}

const ABBR = new Set(['ml', 'cl', 'dl', 'l', 'tsp', 'tbsp', 'fl oz', 'pt', 'qt', 'gal', 'mg', 'g', 'kg', 'oz', 'lb', 'cm']);
const PLURAL = { pinch: 'pinches', dash: 'dashes', bunch: 'bunches', inch: 'inches', box: 'boxes', handful: 'handfuls' };
/** "2 cups", "1 tbsp", "3" (pieces show no unit). */
export function amount(qty, qtyMax, unit) {
  const q = fmtQty(qty);
  const qm = qtyMax ? fmtQty(qtyMax) : '';
  const num = q && qm ? `${q}–${qm}` : q;
  if (!unit || unit === 'piece') return num;
  const many = (qtyMax ?? qty ?? 0) > 1;
  const u = !many || ABBR.has(unit) ? unit : (PLURAL[unit] || `${unit}s`);
  return num ? `${num} ${u}` : u;
}

/** A recipe's ingredient at `f` times its amounts, as the server laid it out (`shown`). */
const shownHtml = (i, f) => lineHtml(amount(i.qty === null ? null : i.qty * f, i.qty_max === null ? null : i.qty_max * f, i.shown.unit), i.shown);

/** Scale factor for showing `want` servings of a recipe made for `base`. */
export const factorFor = (base, want) => (base && want ? want / base : 1);

/** Ingredient/step lines for the editor textarea: a group heading is a line ending in ":". */
export function linesToText(list, field = 'raw') {
  const out = [];
  let grp = null;
  for (const x of list || []) {
    if ((x.grp || null) !== grp) { grp = x.grp || null; if (grp) out.push(`${grp}:`); }
    out.push(String(x[field] ?? '').trim());
  }
  return out.join('\n');
}

/** The editor textarea back to [{raw|text, grp}]. */
export function textToLines(text, field = 'raw') {
  const out = [];
  let grp = null;
  for (const line of String(text || '').split('\n')) {
    const l = line.trim();
    if (!l) continue;
    if (/^[^,]{1,60}:$/.test(l) && !/^\d/.test(l)) { grp = l.slice(0, -1).trim(); continue; }
    out.push({ [field]: l, grp });
  }
  return out;
}

const DAY = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** The share sheet's fields → { link, text }. Android often puts the link inside `text`; a short blurb next to a link is dropped. */
export function sharedInput({ url = '', text = '', title = '' } = {}) {
  const find = (s) => (/https?:\/\/[^\s<>"']+/i.exec(String(s || '')) || [null])[0];
  const link = (/^https?:\/\//i.test(String(url).trim()) ? String(url).trim() : null) || find(text) || find(title);
  let rest = String(text || '').trim();
  if (link) rest = rest.split(link).join(' ').trim();
  if (link && rest.length < 200) rest = '';
  return { link: link ? link.replace(/[).,;!?]+$/, '') : null, text: rest };
}

/** A pasted line that is just a web address. */
export const isLink = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());

/** Route "kitchen/add?url=…" → ['kitchen/add', URLSearchParams]. */
export function splitRoute(r) {
  const i = String(r || '').indexOf('?');
  return i === -1 ? [String(r || ''), new URLSearchParams()] : [r.slice(0, i), new URLSearchParams(r.slice(i + 1))];
}

export function mondayOf(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mins = (m) => (!m ? '' : m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);
const hue = (s) => { let h = 0; for (const c of String(s || '')) h = (h * 31 + c.codePointAt(0)) % 360; return h; };
/** Seconds an add request may take before the page stops waiting (a link may go through a browser and yt-dlp). */
export const ADD_DEADLINE_S = { text: 90, link: 150, file: 150 };
const photoUrl = (f) => `/api/v1/kitchen/photos/${encodeURIComponent(f)}`;

function art(r, cls = 'kc-art') {
  const letter = esc((String(r.title || '?').trim()[0] || '?').toUpperCase());
  return r.photo
    ? `<span class="${cls}"><img src="${photoUrl(r.photo)}" alt="" loading="lazy" decoding="async"></span>`
    : `<span class="${cls} none" style="--h:${hue(r.title)}"><b>${letter}</b></span>`;
}

/** One word-end for plural and -ie/-y/-e endings: "perogies" and "pierogi" both end in i. */
const spellKey = (s) => String(s || '').normalize('NFD').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  .map((w) => (w.length > 3 ? w.replace(/oes$/, 'o').replace(/([^s])s$/, '$1').replace(/(ie|y|e)$/, 'i') : w)).join('');

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/**
 * Is `b` only another spelling of `a` ("Perogies" / "pierogi", "yogurt" /
 * "yoghurt")? Deliberately narrow, since showing too much is harmless and
 * hiding a real alias is not: same first and last letter, one or two letters
 * apart, never anything with a number in it.
 */
export function isSpellingVariant(a, b) {
  if (/\d/.test(`${a}${b}`)) return false;
  const x = spellKey(a); const y = spellKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = Math.min(x.length, y.length);
  if (short < 5 || x[0] !== y[0] || x.at(-1) !== y.at(-1)) return false;
  return editDistance(x, y) <= (short >= 7 ? 2 : 1);
}

/** A list row as shown, with a capital first letter: brackets, note and catalogue name that only respell the name are left out. */
export function shownItem(i) {
  const raw = String(i.name || '');
  const name = raw.replace(/\s*\(([^()]*)\)/g, (all, inside, at) => (isSpellingVariant(raw.slice(0, at).replace(/\([^()]*\)/g, ''), inside) ? '' : all)).trim();
  const extra = (s) => (s && !isSpellingVariant(name, s) ? s : null);
  return { name: name.charAt(0).toUpperCase() + name.slice(1), note: extra(i.note), itemName: extra(i.item_name) };
}

/** Open rows of one item (same catalogue item, or same name) on several store lists: one group each, in order. */
export function groupOpen(open) {
    const mergeKey = (i) => (i.item_id ? `i${i.item_id}` : `n${String(i.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`);
    const by = new Map();
    for (const i of open) { const k = mergeKey(i); (by.get(k) || by.set(k, []).get(k)).push(i); }
    return [...by.values()];
  }

/** 1234 → "$12.34". */
export const money = (c) => (c === null || c === undefined || !Number.isFinite(Number(c)) ? '' : `$${(Number(c) / 100).toFixed(2)}`);
const ago = (iso) => {
  const t = Date.parse(iso); if (!Number.isFinite(t)) return '';
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const EVENT = { added: 'added', matched: 'matched', assigned: 'store set', checked: 'ticked off', unchecked: 'put back', edited: 'edited', qty: 'amount changed', merged: 'merged in', removed: 'removed', product: 'product set' };

/** What still needs a person: the catalogue could not place it, or Claude only suggested. */
/** The Alexa mirror runs by itself; the list says something only when it is stuck (with the reason). */
export const alexaWarning = (m) => (m && m.stuck ? String(m.stuck) : '');

export const needsMatch = (i) => !i.checked && (i.match_state === 'unmatched' || i.match_state === 'suggested');

/**
 * The choices for one row waiting for a match: Claude's suggestion first
 * (with its confidence), then the closest catalogue names, then "new item"
 * and "keep as typed". Pure, for tests.
 */
export function matchChoices(i) {
  const info = i.match_info || {};
  const cands = Array.isArray(info.candidates) ? info.candidates : [];
  const llm = info.llm || null;
  const out = [];
  if (llm?.item_id) {
    const c = cands.find((x) => x.item_id === llm.item_id);
    out.push({ kind: 'item', item_id: llm.item_id, label: c?.name ?? `item ${llm.item_id}`, conf: llm.confidence, best: true });
  }
  if (llm?.new_name) out.push({ kind: 'new', name: llm.new_name, category: llm.category ?? null, label: `New item: ${llm.new_name}`, conf: llm.confidence, best: true });
  for (const c of cands.slice(0, 3)) if (!out.some((o) => o.item_id === c.item_id)) out.push({ kind: 'item', item_id: c.item_id, label: c.name, conf: null, best: false });
  if (!llm?.new_name && i.name) out.push({ kind: 'new', name: i.name, category: null, label: `New item: ${i.name}`, conf: null, best: false });
  out.push({ kind: 'free', label: 'Keep as typed' });
  return { choices: out, reason: llm?.reason || '', error: info.llm_error || '' };
}

const TABS = [['', 'Recipes', 'menu_book'], ['shop', 'Shopping', 'shopping_cart'], ['plan', 'Plan', 'schedule'], ['receipts', 'Receipts', 'description']];

/** Add recipe, empty: what was typed, the attached files, and how the last try went. */
const freshAdd = () => ({ text: '', files: [], thumb: null, busy: null, err: null, attempts: [], manual: false, link: null, lost: false });
const NOTES_MAX = 4000;
const FILE_MAX = 20 * 1024 * 1024;
const CROUTON_MAX = 300 * 1024 * 1024;
const ACCEPT = 'image/*,application/pdf,text/plain,text/html,text/markdown,application/zip,.pdf,.txt,.md,.html,.zip,.crumb';
const isCrouton = (f) => /\.(zip|crumb)$/i.test(f.name || '') || /zip/.test(f.type || '');
const size = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * What the add box holds. A link alone (or with a few words around it) is a link
 * to read; a link with the recipe's text under it is that text, with the link as
 * its source; anything else is text.
 */
export function boxInput(raw) {
  const v = String(raw || '').trim();
  const url = /https?:\/\/\S+/i.exec(v)?.[0];
  if (!url) return { link: null, text: v };
  const rest = v.replace(url, '').trim();
  if (rest.length < 40) return { link: url, text: '' };
  return v.startsWith(url) ? { link: url, text: rest } : { link: null, text: v };
}

export function createKitchen({ host, api, go, confirm: ask }) {
  const S = {
    on: false, route: 'kitchen', tab: '', note: null,
    recipes: null, tags: [], q: '', tag: '', fav: false, listErr: null,
    recipe: null, recipeErr: null, want: null,
    draft: null, draftVia: null, draftWarn: [], draftDup: null, dupAsk: null, add: freshAdd(), importing: false, importErr: null, crouton: null, croutonResult: null, rb: null, pick: {}, acceptSane: false, cmp: null, saving: false,
    shop: null, shopErr: null, editItem: null,
    store: '', manage: false, detail: null, detailErr: null, hist: null,
    week: mondayOf(todayIso()), plan: null, planErr: null, adding: null,
  };
  let timer = null;
  let picker = null; // the open ingredient picker, if any
  const SH = createShare({ host, api });
  const el = () => host();

  async function call(path, opts = {}) {
    let r;
    try { r = await api(path, opts); } catch (e) { throw new Error(`Casa can't be reached (${e?.message || e}).`); }
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) {
      const msg = data && typeof data.error === 'string' && data.error !== 'not_found' ? data.error
        : r.status === 404 ? 'Not found (it may have been deleted).' : `casa answered HTTP ${r.status}`;
      const err = new Error(msg); err.status = r.status; err.data = data; throw err;
    }
    return data;
  }
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const say = (text, bad = false) => { S.note = { text, bad }; paint(); };
  const RX = createReceipts({ call, json, say, paint: () => paint(), go: (r) => go(r), ask: (m, yes) => ask(m, yes) });

  /* ------------------------------------------------------------ paint */

  function head() {
    const tabs = TABS.map(([k, label, ic]) => `<button type="button" class="kt${S.tab === k ? ' on' : ''}" data-go="kitchen${k ? '/' + k : ''}" aria-pressed="${S.tab === k}">${svg(ic)}<span>${label}</span></button>`).join('');
    const [, a] = S.route.split('/');
    const back = a === 'r' || a === 'edit' || a === 'add' ? 'Recipes' : a === 'receipts' ? RX.backLabel(S.route.split('/')) : '';
    return `<div class="dhd">${back ? `<button class="back" data-back type="button">${svg('chevron_left')}<span>${back}</span></button>` : ''}
        <div class="khd"><h2>Kitchen</h2>${S.route === 'kitchen' ? `<button type="button" class="kbtn pri" data-go="kitchen/add">${svg('add')}<span>Add recipe</span></button>` : ''}</div></div>
      <nav class="ktabs" aria-label="Kitchen">${tabs}</nav>
      ${S.note ? `<p class="knote${S.note.bad ? ' bad' : ''}" role="${S.note.bad ? 'alert' : 'status'}">${esc(S.note.text)}</p>` : ''}`;
  }

  /** The Crouton preview ("N recipes, M new, K already in Kitchen") and, after Import, what happened. */
  function croutonHtml() {
    const kept = S.add.text.trim() ? '<p class="khint">The link or text you entered is kept for after this.</p>' : '';
    if (S.croutonResult) {
      const r = S.croutonResult;
      return `<div class="kcard kaddr kcrouton" role="status"><h3>Crouton import</h3><p><b>Imported ${r.imported}</b> new recipe${r.imported === 1 ? '' : 's'}${r.existing ? `; ${r.existing} already in Kitchen` : ''}${r.duplicate ? `; ${r.duplicate} repeated in the file` : ''}.</p>
        ${r.failed.length ? `<p class="kerr" role="alert">${r.failed.length} could not be imported:</p><ul>${r.failed.map((f) => `<li>${esc(f.title)}: ${esc(f.reason)}</li>`).join('')}</ul>` : ''}
        ${r.warnings.length ? `<details><summary>${r.warnings.length} note${r.warnings.length === 1 ? '' : 's'}</summary><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
        ${kept}<div class="krow end"><button type="button" class="kbtn pri" data-crouton-close>Done</button></div></div>`;
    }
    const c = S.crouton;
    if (!c) return '';
    const m = c.summary;
    const fromPhoto = c.items.filter((i) => i.status === 'new' && i.photo_fill?.length);
    const odd = c.items.filter((i) => i.status !== 'new' || (i.warnings.length && !i.photo_fill?.length));
    const rb = S.rb;
    const by = (f) => rb?.items.find((x) => x.file === f);
    const busy = rb && (rb.progress.running + rb.progress.queued) > 0;
    const okN = rb ? rb.items.filter((x) => x.state === 'done').length : 0;
    const saneN = rb ? rb.items.filter((x) => x.state === 'done' && x.sane).length : 0;
    const pickN = Object.values(S.pick).filter((v) => v === 'rebuilt').length;
    const kind = (x) => !x?.image ? '' : x.image.unsure ? ' · picture: unsure, used as a dish photo' : x.image.type === 'recipe_text' ? ' · picture: the recipe itself' : ' · picture: the dish';
    const rows = rb ? c.items.filter((i) => i.status === 'new' && by(i.file)).map((i) => {
      const x = by(i.file), p = S.pick[i.file] === 'rebuilt';
      const st = x.state === 'done' ? `${x.via}${x.cached ? ' (saved earlier)' : ''}` : x.state === 'failed' ? `could not rebuild: ${x.error}` : x.state;
      return `<li class="kcrow"><div><b>${esc(i.title)}</b><small>${esc(st)}${esc(kind(x))}</small>
        ${x.state === 'done' ? `<small class="${x.sane ? 'ok' : 'warn'}">${x.sane ? 'counts look right' : 'check this one'}${x.flags.length ? ': ' + esc(x.flags.join('; ')) : ''}</small>` : ''}</div>
        ${x.state === 'done' ? `<div class="krow small"><button type="button" class="kbtn ghost" data-crouton-compare="${esc(i.file)}">Compare</button>
          <label class="kchk"><input type="checkbox" data-crouton-pick="${esc(i.file)}"${p ? ' checked' : ''}> Use rebuilt</label></div>` : ''}</li>`;
    }).join('') : '';
    return `<div class="kcard kaddr kcrouton"><h3>Crouton import</h3><p><b>${m.recipes} recipe${m.recipes === 1 ? '' : 's'}</b>: ${m.new} new, ${m.existing} already in Kitchen${m.duplicate ? `, ${m.duplicate} repeated in the file (skipped)` : ''}${m.failed ? `, ${m.failed} cannot be imported` : ''}. ${m.with_photo} new with a photo.</p>
      ${fromPhoto.length ? `<div class="kcrouton-photo"><p><b>${fromPhoto.length}</b> ${fromPhoto.length === 1 ? 'has' : 'have'} no recipe text and will be read from ${fromPhoto.length === 1 ? 'its' : 'their'} photo when imported (a picture of the dish is imported as it is and marked “needs a recipe”):</p>
        <ul>${fromPhoto.map((i) => `<li>${esc(i.title)}: ${esc(i.photo_fill.length === 2 ? 'no text; will read from photo' : `no ${i.photo_fill[0]}; will read ${i.photo_fill[0]} from photo`)}${by(i.file)?.filled?.length ? ` · rebuilt: filled ${esc(by(i.file).filled.join(' and '))} from the photo` : ''}</li>`).join('')}</ul></div>` : ''}
      ${odd.length ? `<details${m.failed ? ' open' : ''}><summary>Details</summary><ul>${odd.map((i) => `<li>${esc(i.title)}: ${esc(i.status === 'failed' ? i.reason : i.status === 'existing' ? 'already in Kitchen' : i.status === 'duplicate' ? 'repeated in the file' : i.warnings.join(' '))}</li>`).join('')}</ul></details>` : ''}
      ${c.rebuild_available && m.new ? `<div class="krow small"><button type="button" class="kbtn" data-crouton-rebuild${busy ? ' disabled' : ''}>${busy ? `Rebuilding ${rb.progress.done + rb.progress.failed} of ${rb.progress.total}…` : rb ? 'Rebuild again' : 'Rebuild all with Claude'}</button>
        <small>Re-reads each recipe from its link, its recipe-page photo, or tidies the Crouton text. Nothing changes until you pick it.</small></div>` : ''}
      ${rb ? `<p class="kprog">${okN} rebuilt, ${rb.progress.failed} could not be, ${rb.progress.queued + rb.progress.running} still working.</p>
        ${busy ? `<progress max="${rb.progress.total}" value="${rb.progress.done + rb.progress.failed}"></progress>` : ''}
        <label class="kchk"><input type="checkbox" data-crouton-sane${S.acceptSane ? ' checked' : ''}> Use rebuilt where the counts look right (${saneN})</label>
        <ul class="kcrows">${rows}</ul>` : ''}
      ${cmpHtml()}
      ${S.importErr ? `<p class="kerr" role="alert">${esc(S.importErr)}</p>` : ''}${kept}
      <div class="krow end"><button type="button" class="kbtn ghost" data-crouton-close${S.importing ? ' disabled' : ''}>Cancel</button><button type="button" class="kbtn pri" data-crouton-go${m.new && !S.importing && !busy ? '' : ' disabled'}>${S.importing ? 'Importing…' : m.new ? `Import ${m.new} new${pickN || (S.acceptSane && saneN) ? ' (some rebuilt)' : ''}` : 'Nothing new to import'}</button></div></div>`;
  }

  /** The original Crouton recipe and the rebuilt one, side by side. */
  function cmpHtml() {
    const d = S.cmp;
    if (!d) return '';
    if (d.loading) return '<p class="kprog">loading…</p>';
    const col = (title, r) => !r ? `<div><h4>${title}</h4><p class="kerr">Nothing rebuilt.</p></div>` : `<div><h4>${title}</h4><p><b>${esc(r.title)}</b></p>
      <p><small>${[r.servings ? `serves ${r.servings}` : '', r.prep_min ? `prep ${r.prep_min} min` : '', r.cook_min ? `cook ${r.cook_min} min` : '', r.total_min ? `total ${r.total_min} min` : ''].filter(Boolean).join(' · ') || 'no times'}</small></p>
      <p><small>${(r.ingredients || []).length} ingredients, ${(r.steps || []).length} steps</small></p>
      <ul>${(r.ingredients || []).map((i) => `<li>${esc(i.raw ?? i.name)}</li>`).join('')}</ul>
      <ol>${(r.steps || []).map((x) => `<li>${esc(x.text)}</li>`).join('')}</ol></div>`;
    const img = d.image ? `<p><small>Picture: ${d.image.unsure ? esc(d.image.note) : d.image.type === 'recipe_text' ? 'a photo of the recipe itself (read as text, not kept as the picture)' : 'a photo of the dish (kept as the picture)'}${d.image.confidence !== null ? ` (${Math.round(d.image.confidence * 100)}% sure)` : ''}</small></p>` : '';
    return `<div class="kcmp"><div class="krow small"><b>${esc(d.original.title)}</b><button type="button" class="kbtn ghost" data-crouton-compare-close>Close</button></div>${img}
      ${d.filled?.length ? `<p><small>Filled from the photo: ${esc(d.filled.join(' and '))}. Text the export already had is kept as it was.</small></p>` : d.missing?.length ? `<p><small>The export has no ${esc(d.missing.join(' or '))}; Rebuild reads ${d.missing.length === 2 ? 'them' : 'it'} from the photo.</small></p>` : ''}
      ${d.rebuild?.flags?.length ? `<p class="kerr">${esc(d.rebuild.flags.join('; '))}</p>` : ''}
      ${(d.warnings || []).map((w) => `<p><small>${esc(w)}</small></p>`).join('')}
      <div class="kcols">${col('Crouton (original)', d.original)}${col(`Rebuilt${d.rebuild?.via ? ' via ' + esc(d.rebuild.via) : ''}`, d.rebuilt)}</div></div>`;
  }

  async function pollRebuild() {
    const c = S.crouton;
    if (!c) return;
    try { S.rb = await call(`/api/v1/kitchen/import/crouton/${c.session}/rebuild`); } catch (e) { S.importErr = e.message; paint(); return; }
    paint();
    if (S.rb.progress.running + S.rb.progress.queued > 0) setTimeout(pollRebuild, 1500);
  }

  function recipesHtml() {
    const chips = [`<button type="button" class="kchip${!S.fav && !S.tag ? ' on' : ''}" data-filter="">All</button>`,
      `<button type="button" class="kchip${S.fav ? ' on' : ''}" data-filter="fav">★ Favourites</button>`,
      ...S.tags.map((t) => `<button type="button" class="kchip${S.tag === t ? ' on' : ''}" data-filter="tag:${esc(t)}">${esc(t)}</button>`)].join('');
    let list;
    if (S.listErr) list = `<p class="kerr" role="alert">Recipes could not load: ${esc(S.listErr)} <button type="button" class="kbtn ghost" data-reload>Try again</button></p>`;
    else if (!S.recipes) list = '<p class="empty">loading…</p>';
    else if (!S.recipes.length) list = S.q || S.fav || S.tag ? '<p class="empty">Nothing matches.</p>' : '<div class="kcard"><p class="empty">No recipes yet. Tap Add recipe to add one from a link, text, a photo or a file.</p></div>';
    else {
      list = `<div class="kgrid">${S.recipes.map((r) => `<button type="button" class="kc" data-go="kitchen/r/${r.id}">${art(r)}
        <span class="kc-t">${esc(r.title)}${r.fav ? ' <i class="kstar" aria-label="favourite">★</i>' : ''}</span>
        <span class="kc-m">${[r.total_min ? mins(r.total_min) : '', r.servings ? `serves ${fmtQty(r.servings)}` : ''].filter(Boolean).join(' · ') || '&nbsp;'}</span></button>`).join('')}</div>`;
    }
    return `<div class="ksearch">${svg('search')}<input type="search" data-q value="${esc(S.q)}" placeholder="Search title, tag or ingredient" aria-label="Search recipes"></div>
      <div class="kchips">${chips}</div>${list}`;
  }

  /** A recipe saved without its text: the reason, and a Retry that reads its picture again. */
  function needsHtml(r) {
    if (!(r.tags || []).includes('needs recipe')) return '';
    const why = /^Needs a recipe: (.*)$/m.exec(r.notes || '')?.[1] || 'it has no ingredients or steps.';
    const busy = S.reading === r.id;
    return `<div class="kneeds" role="status"><p class="kerr"><b>Needs a recipe:</b> ${esc(why)}</p>
      ${r.photo ? `<button type="button" class="kbtn" data-read-photo${busy ? ' disabled' : ''}>${busy ? 'Reading the photo…' : 'Read the photo again'}</button>` : '<small>Add a photo of the recipe, or edit it to type the recipe in.</small>'}</div>`;
  }

  function recipeHtml() {
    if (S.recipeErr) return `<p class="kerr" role="alert">${esc(S.recipeErr)}</p><button type="button" class="kbtn ghost" data-go="kitchen">All recipes</button>`;
    const r = S.recipe;
    if (!r) return '<p class="empty">loading…</p>';
    const want = S.want ?? r.servings;
    const f = factorFor(r.servings, want);
    let grp = null;
    const ings = (r.ingredients || []).map((i) => {
      const h = (i.grp || null) !== grp ? ((grp = i.grp || null) ? `<li class="kgrp">${esc(grp)}</li>` : '') : '';
      return `${h}<li>${shownHtml(i, f)}</li>`;
    }).join('');
    grp = null;
    let n = 0;
    const steps = (r.steps || []).map((s) => {
      const h = (s.grp || null) !== grp ? ((grp = s.grp || null) ? `<li class="kgrp">${esc(grp)}</li>` : '') : '';
      return `${h}<li><span class="kn">${++n}</span><p>${esc(s.text)}</p></li>`;
    }).join('');
    const meta = [r.prep_min ? `Prep ${mins(r.prep_min)}` : '', r.cook_min ? `Cook ${mins(r.cook_min)}` : '', r.total_min ? `Total ${mins(r.total_min)}` : '', r.yield_text || ''].filter(Boolean);
    let src = '';
    if (r.source_url) { try { src = `<a class="ksrc" href="${esc(r.source_url)}" target="_blank" rel="noopener noreferrer">${esc(new URL(r.source_url).hostname.replace(/^www\./, ''))}</a>`; } catch { /* bad url */ } }
    return `<article class="krecipe">
      ${r.photo ? `<div class="khero" data-zoom role="button" tabindex="0" aria-label="View the photo full screen"><img src="${photoUrl(r.photo)}" alt=""></div>` : ''}
      <div class="kcard">
        <div class="ktitle"><h3>${esc(r.title)}</h3><button type="button" class="kfav${r.fav ? ' on' : ''}" data-fav aria-pressed="${!!r.fav}" aria-label="${r.fav ? 'Remove from my favourites' : 'Add to my favourites'}">${r.fav ? '★' : '☆'}</button></div>
        ${needsHtml(r)}
        ${r.description ? `<p class="kdesc">${esc(r.description)}</p>` : ''}
        ${meta.length || src ? `<p class="kmeta">${meta.map(esc).join(' · ')}${meta.length && src ? ' · ' : ''}${src}</p>` : ''}
        ${r.tags?.length ? `<div class="kchips small">${r.tags.map((t) => `<span class="kchip">${esc(t)}</span>`).join('')}</div>` : ''}
        <p class="kby">Added by ${esc(r.created_by)}${r.updated_by && r.updated_by !== r.created_by ? `, edited by ${esc(r.updated_by)}` : ''}</p>
        ${SH.html(r, want)}
      </div>
      <div class="kcard">
        <div class="kserv"><span>Servings</span>
          ${r.servings ? `<button type="button" class="kround" data-serv="-1" aria-label="Fewer servings">−</button><b>${fmtQty(want)}</b><button type="button" class="kround" data-serv="1" aria-label="More servings">+</button>${want !== r.servings ? `<button type="button" class="klink" data-serv="reset">reset to ${fmtQty(r.servings)}</button>` : ''}`
            : '<small>not set (edit the recipe to scale it)</small>'}</div>
        <h4>Ingredients</h4><ul class="king">${ings || '<li class="empty">none</li>'}</ul>
        <div class="krow"><button type="button" class="kbtn pri" data-to-list${ings ? '' : ' disabled'}>${svg('shopping_cart')}<span>Add to shopping list</span></button></div>
      </div>
      ${steps ? `<div class="kcard"><h4>Steps</h4><ol class="ksteps">${steps}</ol></div>` : ''}
      ${r.notes ? `<div class="kcard"><h4>Notes</h4><p class="kdesc">${esc(r.notes)}</p></div>` : ''}
      <div class="kcard">
        <form class="krow" data-plan-it><label class="kfield grow"><span>Plan it for</span><input type="date" name="date" value="${todayIso()}" required></label>
          <button type="submit" class="kbtn">${svg('schedule')}<span>Add to plan</span></button></form>
        <div class="krow"><button type="button" class="kbtn" data-go="kitchen/edit/${r.id}">Edit</button>
          <label class="kbtn">${svg('photo_library')}<span>${r.photo ? 'Change photo' : 'Add photo'}</span><input type="file" accept="image/*" data-photo hidden></label>
          <button type="button" class="kbtn bad" data-delete>Delete</button></div>
      </div></article>`;
  }

  /** Add recipe: one box for a link or text, one photo or file, one submit; after a failure, why, and the ways on. */
  function addHtml() {
    if (S.crouton || S.croutonResult) return croutonHtml();
    const A = S.add, off = A.busy ? ' disabled' : '', n = A.files.length;
    const f = A.files[0];
    const file = n ? `<div class="kfile">${A.thumb ? `<img src="${esc(A.thumb)}" alt="">` : svg('description')}
          <div><b>${esc(n > 1 ? `${n} Crouton files` : f.name || 'Photo')}</b><small>${size(A.files.reduce((t, x) => t + x.size, 0))}${n === 1 && isCrouton(f) ? ' · Crouton export' : ''}</small></div>
          <button type="button" class="kround" data-add-remove aria-label="Remove ${n > 1 ? 'the files' : 'the file'}"${off}>${svg('close')}</button></div>` : '';
    const fail = A.err ? `<div class="kerr" role="alert"><p><b>${esc(A.err)}</b></p>
        ${A.attempts.length > 1 || (A.attempts.length && !A.err.includes(A.attempts[0].error)) ? `<ol class="kattempts">${A.attempts.map((x) => `<li><b>${esc(x.label)}</b>: ${esc(x.error)}</li>`).join('')}</ol>` : ''}
        ${A.manual ? `<p>${A.link ? `<a href="${esc(A.link)}" target="_blank" rel="noopener noreferrer">Open the page</a>, copy its text and paste it under the link, or add a screenshot of the recipe.` : 'Paste the text above, or add a screenshot of the recipe.'}</p>` : ''}
        ${A.tried ? '<div class="krow"><button type="button" class="kbtn" data-add-self>Fill it in myself</button></div>' : ''}
      </div>` : '';
    return `<form data-add-in class="kcard kaddr">
        <h3>Add a recipe</h3>
        ${A.lost ? '<p class="kerr" role="alert">The shared picture did not come through (casa\'s offline helper was not ready). Add it again with Photo or file.</p>' : ''}
        <label class="kfield"><span>Link or recipe text</span>
          <textarea name="input" rows="${A.text.length > 200 || A.manual ? 8 : 4}" placeholder="Paste a link, or the ingredients and steps"${A.busy ? ' readonly' : ''}>${esc(A.text)}</textarea></label>
        ${file}
        <div class="kadd-acts">
          <label class="kbtn${A.busy ? ' off' : ''}">${svg('attach_file')}<span>${n ? 'Change file' : 'Photo or file'}</span><input type="file" accept="${ACCEPT}" multiple data-add-file class="kpick"${off}></label>
          <button type="submit" class="kbtn pri"${off}>${A.busy ? 'Reading…' : 'Read recipe'}</button>
        </div>
        ${A.busy ? `<p class="knote" role="status">${esc(A.busy)}</p>` : fail || '<p class="khint">Photos, PDFs, text files and Crouton exports work.</p>'}
      </form>`;
  }

  /** The draft repeats a recipe: what is there, and the ways on. */
  function dupHtml() {
    const ask = S.dupAsk;
    const list = ask?.duplicates || S.draftDup?.duplicates || [];
    if (!list.length || S.draft?.id) return '';
    const what = (d) => d.kind === 'same' ? 'from this source' : d.kind === 'link' ? 'from this link' : d.source_url ? 'same name, another source' : 'same name';
    const rows = list.slice(0, 3).map((d) => `<li><button type="button" class="klink" data-go="kitchen/r/${d.id}">${esc(d.title)}</button> <span class="kc-m">(${what(d)}${d.missing.length ? `; it has no ${d.missing.join(' or ')}` : ''})</span>
        ${ask && d.missing.length ? ` <button type="button" class="kbtn ghost" data-dup-fill="${d.id}">Fill its missing ${esc(d.missing.join(' and '))} from this</button>` : ''}</li>`).join('');
    const same = list.some((d) => d.kind === 'same');
    const sug = ask?.suggested_title || S.draftDup?.suggested_title;
    return `<div class="kcard kwarn" role="${ask ? 'alert' : 'status'}"><p><b>${ask ? esc(ask.error) : 'Already in Kitchen:'}</b></p><ul>${rows}</ul>
      ${ask ? `<div class="krow small">${sug ? `<button type="button" class="kbtn pri" data-dup-save="${esc(sug)}">Save as “${esc(sug)}”</button>` : ''}${same ? '' : '<button type="button" class="kbtn ghost" data-dup-save="">Save anyway</button>'}</div>` : ''}</div>`;
  }

  function editHtml() {
    const d = S.draft;
    if (!d) return '<p class="empty">loading…</p>';
    const via = S.draftVia === 'json-ld' ? 'Imported from the page\'s recipe data.' : ''; // the other readers say so in their own warning
    const warn = [via, ...(S.draftWarn || [])].filter(Boolean);
    const v = (x) => esc(x ?? '');
    return `${dupHtml()}<form class="kedit" data-edit>
      ${warn.length ? `<div class="kcard kwarn" role="status">${warn.map((w) => `<p>${esc(w)}</p>`).join('')}${d.image_url && !d.id ? '<p>The page\'s picture will be saved with it.</p>' : ''}</div>` : ''}
      <div class="kcard">
        <label class="kfield"><span>Title</span><input name="title" value="${v(d.title)}" required maxlength="200"></label>
        <div class="krow">
          <label class="kfield"><span>Servings</span><input name="servings" type="number" min="0" step="any" inputmode="decimal" value="${v(d.servings)}"></label>
          <label class="kfield"><span>Prep (min)</span><input name="prep_min" type="number" min="0" inputmode="numeric" value="${v(d.prep_min)}"></label>
          <label class="kfield"><span>Cook (min)</span><input name="cook_min" type="number" min="0" inputmode="numeric" value="${v(d.cook_min)}"></label>
        </div>
        <label class="kfield"><span>Tags (comma separated)</span><input name="tags" value="${v((d.tags || []).join(', '))}" placeholder="dinner, pasta"></label>
        <label class="kfield"><span>Source link</span><input name="source_url" type="url" inputmode="url" value="${v(d.source_url)}"></label>
        <label class="kfield"><span>Description</span><textarea name="description" rows="2">${v(d.description)}</textarea></label>
      </div>
      <div class="kcard">
        <label class="kfield"><span>Ingredients, one per line ("For the sauce:" starts a section)</span>
          <textarea name="ingredients" rows="10" placeholder="2 cups flour&#10;1 tsp salt">${v(linesToText(d.ingredients, 'raw'))}</textarea></label>
        <label class="kfield"><span>Steps, one per line</span><textarea name="steps" rows="8">${v(linesToText(d.steps, 'text'))}</textarea></label>
        <label class="kfield"><span>Notes</span><textarea name="notes" rows="2">${v(d.notes)}</textarea></label>
      </div>
      <div class="krow end"><button type="button" class="kbtn" data-cancel>Cancel</button><button type="submit" class="kbtn pri"${S.saving ? ' disabled' : ''}>${S.saving ? 'Saving…' : 'Save recipe'}</button></div>
    </form>`;
  }

  function itemHtml(i, cats) {
    const a = amount(i.qty, null, i.unit);
    const from = i.sources?.length ? `<small>for ${i.sources.map((s) => esc(s.title)).join(', ')}</small>` : '';
    const old = i.price_age_days !== null && i.price_age_days !== undefined && i.price_age_days > 60 ? `price ${i.price_age_days} d old` : '';
    const priced = i.checked ? '' : [S.store ? '' : i.store_name, i.product_label, i.est_price ? `≈ ${i.est_price}` : '', i.unit_price, old].filter(Boolean).map(esc).join(' · ');
    const shown = shownItem(i);
    const named = shown.itemName ? ` <small>(${esc(shown.itemName)})</small>` : '';
    const edit = itemEditHtml(i, cats);
    return `<li class="kitem${i.checked ? ' done' : ''}">
      <button type="button" class="kcheck" data-check="${i.id}" aria-pressed="${i.checked}" aria-label="${i.checked ? 'Put back' : 'Got it'}: ${esc(shown.name)}">${i.checked ? svg('check') : ''}</button>
      <button type="button" class="kitem-t" data-item="${i.id}"><span>${a ? `<b>${esc(a)}</b> ` : ''}${esc(shown.name)}${named}${shown.note ? ` <small>(${esc(shown.note)})</small>` : ''}</span>${from}${priced ? `<small class="kprice">${priced}</small>` : ''}</button>
      ${needsMatch(i) ? '<span class="ktag ask" title="Not matched to a catalogue item yet">check</span>' : ''}
    </li>${edit}`;
  }

  const nameKeyish = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const storeOpts = (sel) => (S.shop?.stores || []).map((s) => `<option value="${s.id}"${String(sel) === String(s.id) ? ' selected' : ''}>${esc(s.name)}</option>`).join('');

  /** The inline editor under one shopping-list item (not the recipe editor, editHtml). */
  function itemEditHtml(i, cats) {
    return S.editItem === i.id ? `<form class="kitem-edit" data-item-edit="${i.id}">
        <label class="kfield grow"><span>Item</span><input name="name" value="${esc(i.name)}" required></label>
        <div class="krow"><label class="kfield"><span>Qty</span><input name="qty" type="number" step="any" min="0" inputmode="decimal" value="${esc(i.qty ?? '')}"></label>
        <label class="kfield"><span>Unit</span><input name="unit" value="${esc(i.unit ?? '')}"></label>
        <label class="kfield"><span>Aisle</span><select name="category">${cats.map((c) => `<option${c === i.category ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></label></div>
        <div class="krow end"><button type="button" class="kbtn bad" data-item-del="${i.id}">Remove</button><button type="submit" class="kbtn pri">Save</button></div></form>${shopExtras(i)}` : '';
  }

  /** Open entries of one item on several store lists, as one row for the All view (null = not a merge). */
  /** All view: one row for an item on several store lists. Each store chip ticks / opens its own entry. */
  function mergedHtml(g, cats) {
    const first = g[0];
    const a = amount(first.qty, null, first.unit);
    const same = g.every((o) => o.qty === first.qty && o.unit === first.unit);
    const shown = shownItem(first);
    const chips = g.map((o) => {
      const where = esc(o.store_name || 'Anywhere');
      const q = !same && amount(o.qty, null, o.unit) ? ` <b>${esc(amount(o.qty, null, o.unit))}</b>` : '';
      return `<span class="kmchip"><button type="button" class="kcheck" data-check="${o.id}" aria-pressed="false" aria-label="Got it at ${where}: ${esc(shownItem(o).name)}"></button><button type="button" class="kmstore" data-item="${o.id}">${where}${q}</button></span>`;
    }).join('');
    return `<li class="kitem kmerged"><div class="kmbody"><button type="button" class="kitem-t" data-item="${first.id}"><span>${same && a ? `<b>${esc(a)}</b> ` : ''}${esc(shown.name)}${shown.note ? ` <small>(${esc(shown.note)})</small>` : ''}</span></button>
      <div class="kmchips">${chips}</div></div>${g.some(needsMatch) ? '<span class="ktag ask" title="Not matched to a catalogue item yet">check</span>' : ''}</li>${g.map((o) => itemEditHtml(o, cats)).join('')}`;
  }


  /** Under a row: move it to another store's list, or put it on another one too (one tap each). */
  function storeMoves(i) {
    const stores = S.shop?.stores || [];
    if (!stores.length) return '';
    const here = i.store_id ?? null;
    const name = (id) => (id === null ? 'Anywhere' : stores.find((s) => s.id === id)?.name ?? 'a removed store');
    // Lists that already have this item open (each one its own entry).
    const same = (o) => (i.item_id ? o.item_id === i.item_id : !o.item_id && nameKeyish(o.name) === nameKeyish(i.name));
    const on = new Set(S.shop.items.filter((o) => !o.checked && o.id !== i.id && same(o)).map((o) => o.store_id ?? null));
    const moveTo = [...stores.filter((s) => s.id !== here).map((s) => [s.id, s.name]), ...(here !== null ? [['', 'Anywhere']] : [])];
    const also = i.checked ? [] : stores.filter((s) => s.id !== here && !on.has(s.id));
    const usual = (i.usual_stores || []).map((id) => stores.find((s) => s.id === id)?.name).filter(Boolean);
    return `<div class="kstore-moves">
      <p class="sm"><b>${esc(name(here))}</b>${on.size ? ` <small>also on ${esc([...on].map(name).join(', '))}</small>` : ''}</p>
      <div class="krow small"><span class="klbl">Move to</span>${moveTo.map(([id, n]) => `<button type="button" class="kbtn ghost sm" data-store-move="${i.id}" data-to="${id}">${esc(n)}</button>`).join('')}</div>
      ${also.length ? `<div class="krow small"><span class="klbl">Also on</span>${also.map((s) => `<button type="button" class="kbtn ghost sm" data-store-also="${i.id}" data-to="${s.id}">+ ${esc(s.name)}</button>`).join('')}</div>` : ''}
      ${i.item_id ? `<p class="sm"><small>${usual.length ? `New ${esc(i.item_name || i.name)} goes to ${esc(usual.join(' and '))}.` : `New ${esc(i.item_name || i.name)} goes to Anywhere.`}</small></p>` : ''}
    </div>`;
  }

  /** Under an open row: its store, where it is cheapest, add a price, history. */
  function shopExtras(i) {
    if (!S.shop?.stores) return '';
    const stores = S.shop.stores;
    const pick = storeMoves(i);
    let offers = '';
    if (i.item_id) {
      const d = S.detail?.item?.id === i.item_id ? S.detail : null;
      if (S.detailErr) offers = `<p class="kerr" role="alert">${esc(S.detailErr)}</p>`;
      else if (!d) offers = '<p class="empty sm">loading prices…</p>';
      else if (!d.offers.length) offers = `<p class="empty sm">No prices ${d.prices?.length ? 'to compare ' : ''}for ${esc(d.item.name)} yet.</p>`;
      else {
        offers = `<ul class="koffers">${d.offers.map((o) => {
          const on = o.store_id === i.store_id && (!i.product_id || o.product_id === i.product_id);
          return `<li${on ? ' class="on"' : ''}><span><b>${esc(o.store ?? '?')}</b> ${esc(o.label ?? '')}<small>${esc([money(o.price_cents), o.kind, ago(o.observed_at)].filter(Boolean).join(' · '))}</small></span>
            <span class="kup">${esc(o.unit_price)}</span>${on ? '<span class="ktag">on list</span>' : `<button type="button" class="kbtn ghost sm" data-use="${i.id}:${o.store_id}:${o.product_id ?? ''}">Use</button>`}</li>`;
        }).join('')}</ul>`;
      }
      const only = (d?.prices || []).filter((o) => o.not_compared);
      if (only.length) {
        offers += `<ul class="koffers">${only.map((o) => `<li><span><b>${esc(o.store ?? '?')}</b> ${esc(o.label ?? '')}<small>${esc([money(o.price_cents), o.kind, ago(o.observed_at), o.not_compared].filter(Boolean).join(' · '))}</small></span></li>`).join('')}</ul>`;
      }
      if (stores.length) {
        offers += `<form class="krow kprice-add" data-price-add="${i.item_id}">
          <label class="kfield"><span>Store</span><select name="store_id" required>${storeOpts(i.store_id ?? stores[0].id)}</select></label>
          <label class="kfield grow"><span>Product and size</span><input name="label" placeholder="e.g. Kirkland flour 2x10 lb" required></label>
          <label class="kfield"><span>Price</span><input name="price" inputmode="decimal" placeholder="12.99" required></label>
          <button type="submit" class="kbtn">Add price</button></form>`;
      }
    } else if (!needsMatch(i)) offers = '<p class="empty sm">Kept as typed: no catalogue item, so no prices.</p>';
    const hist = S.hist?.id === i.id ? (S.hist.err ? `<p class="kerr" role="alert">${esc(S.hist.err)}</p>`
      : `<ul class="khist">${S.hist.list.map((e) => `<li><small>${esc(ago(e.at))}</small> ${esc(e.actor)} ${esc(EVENT[e.kind] || e.kind)}${e.origin && e.kind === 'added' ? ` <small>(${esc(e.origin)})</small>` : ''}</li>`).join('') || '<li class="empty">nothing yet</li>'}</ul>`) : '';
    const typed = i.item_id ? i.match_info?.typed : null;
    const as = typed ? `<p class="sm"><small>Added as “${esc(typed)}”.</small> <button type="button" class="klink" data-match="${i.id}" data-free>Not the same? Keep as typed</button></p>` : '';
    return `<div class="kitem-more">${as}${pick}${offers}
      <div class="krow end"><button type="button" class="klink" data-hist="${i.id}">${S.hist?.id === i.id ? 'Hide history' : 'History'}</button></div>${hist}</div>`;
  }

  function matchHtml(list) {
    if (!list.length) return '';
    return `<div class="kcard kmatch"><h4>Check ${list.length === 1 ? 'this one' : `these ${list.length}`}</h4><ul>${list.map((i) => {
      const m = matchChoices(i);
      const btns = m.choices.map((c) => {
        const conf = c.conf !== null && c.conf !== undefined ? ` <small>${Math.round(c.conf * 100)}%</small>` : '';
        const data = c.kind === 'item' ? `data-match="${i.id}" data-to="${c.item_id}"` : c.kind === 'new' ? `data-match="${i.id}" data-new="${esc(c.name)}" data-cat="${esc(c.category ?? '')}"` : `data-match="${i.id}" data-free`;
        return `<button type="button" class="kbtn${c.best ? ' pri' : c.kind === 'free' ? ' ghost' : ''} sm" ${data}>${c.kind === 'item' && c.best ? 'Yes: ' : ''}${esc(c.label)}${conf}</button>`;
      }).join('');
      const why = m.error ? `<small class="kwarn">${esc(m.error)}</small>` : m.reason ? `<small>${esc(m.reason)}</small>` : i.match_state === 'unmatched' ? '<small>Asking Claude for a suggestion…</small>' : '';
      return `<li><p><b>“${esc(i.name)}”</b>${m.choices[0]?.best ? ' — did you mean…' : ''} ${why}</p><div class="krow small">${btns}</div></li>`;
    }).join('')}</ul></div>`;
  }

  function storesHtml(open) {
    const st = S.shop.stores;
    if (!st) return '';
    const tot = new Map((S.shop.totals || []).map((t) => [t.store_id, t]));
    const chip = (key, label, t) => `<button type="button" class="kchip${S.store === key ? ' on' : ''}" data-store="${key}">${esc(label)}${t ? ` <small>${t.items}${t.est_cents ? ` · ${money(t.est_cents)}` : ''}</small>` : ''}</button>`;
    const chips = [chip('', 'All', null), ...st.map((s) => chip(String(s.id), s.name, tot.get(s.id))), ...(tot.get(null) && st.length ? [chip('none', 'Anywhere', tot.get(null))] : []),
      `<button type="button" class="kchip${S.manage ? ' on' : ''}" data-manage>${st.length ? 'Stores…' : '+ Add your stores'}</button>`].join('');
    let sum = '';
    if (S.store) {
      const t = tot.get(S.store === 'none' ? null : Number(S.store));
      sum = `<p class="ktotal">${t ? `${t.items} item${t.items === 1 ? '' : 's'}${t.est_cents ? `, about <b>${money(t.est_cents)}</b>${t.priced < t.items ? ` (${t.priced} priced)` : ''}` : ', no prices yet'}` : 'Nothing for this store.'}</p>`;
    }
    const manage = S.manage ? `<div class="kcard kstores">${st.length ? `<ul>${st.map((s) => `<li><span><b>${esc(s.name)}</b></span><button type="button" class="kx" data-store-del="${s.id}" aria-label="Remove ${esc(s.name)}">${svg('close')}</button></li>`).join('')}</ul>` : ''}
      <form class="krow" data-store-add><input name="name" class="grow" placeholder="Store name, e.g. Costco" aria-label="Store name" maxlength="80" required>
        <button type="submit" class="kbtn pri">Add</button></form></div>` : '';
    void open;
    return `<div class="kchips kstorebar">${chips}</div>${sum}${manage}`;
  }

  function mirrorHtml() {
    const w = alexaWarning(S.shop.mirror);
    return w ? `<p class="kwarn kalexa" role="status">${esc(w)}</p>` : '';
  }

  function shopHtml() {
    const toStore = S.store && S.store !== 'none' ? S.shop?.stores?.find((s) => String(s.id) === S.store) : null;
    const add = `<form class="kcard kadd" data-add><textarea name="text" rows="1" placeholder="${toStore ? `Add to ${esc(toStore.name)}, e.g. milk` : 'Add an item, e.g. 2 lb chicken'}" aria-label="${toStore ? `Add to the ${esc(toStore.name)} list` : 'Add to the list'}" required></textarea><button type="submit" class="kbtn pri" aria-label="Add">${svg('add')}</button></form>`;
    if (S.shopErr) return `${add}<p class="kerr" role="alert">The list could not load: ${esc(S.shopErr)} <button type="button" class="kbtn ghost" data-reload>Try again</button></p>`;
    if (!S.shop) return `${add}<p class="empty">loading…</p>`;
    const cats = S.shop.categories || [];
    const inStore = (i) => !S.store || (S.store === 'none' ? i.store_id === null || i.store_id === undefined : String(i.store_id) === S.store);
    const open = S.shop.items.filter((i) => !i.checked && inStore(i));
    const done = S.shop.items.filter((i) => i.checked);
    const asks = S.shop.items.filter(needsMatch);
    // All view: an item on several store lists is ONE row (each store's entry stays its own, ticked on its chip).
    const rows = S.store ? open.map((i) => [i]) : groupOpen(open);
    const groups = cats.map((c) => [c, rows.filter((g) => g[0].category === c)]).filter(([, l]) => l.length);
    return `${add}${mirrorHtml()}${S.shop.claude_notice ? `<p class="kerr" role="alert">${esc(S.shop.claude_notice)}</p>` : ''}${matchHtml(asks)}${storesHtml(open)}
      ${open.length ? groups.map(([c, l]) => `<h4 class="kaisle">${esc(c)}</h4><ul class="klist kcard">${l.map((g) => (g.length > 1 ? mergedHtml(g, cats) : itemHtml(g[0], cats))).join('')}</ul>`).join('')
        : `<p class="empty">${S.store ? 'Nothing on the list for this store.' : 'The list is empty.'}</p>`}
      ${done.length ? `<div class="kdone-h"><h4 class="kaisle">In the cart (${done.length})</h4><button type="button" class="klink" data-clear>Clear</button></div>
        <ul class="klist kcard dim">${done.map((i) => itemHtml(i, cats)).join('')}</ul>` : ''}`;
  }

  function planHtml() {
    const nav = `<div class="kweek"><button type="button" class="kround" data-week="-7" aria-label="Previous week">${svg('chevron_left')}</button>
      <b>${S.week === mondayOf(todayIso()) ? 'This week' : `Week of ${DAY(S.week)}`}</b>
      <button type="button" class="kround" data-week="7" aria-label="Next week">${svg('chevron_right')}</button></div>`;
    if (S.planErr) return `${nav}<p class="kerr" role="alert">The plan could not load: ${esc(S.planErr)} <button type="button" class="kbtn ghost" data-reload>Try again</button></p>`;
    if (!S.plan) return `${nav}<p class="empty">loading…</p>`;
    const today = todayIso();
    const options = (S.recipes || []).map((r) => `<option value="${r.id}">${esc(r.title)}</option>`).join('');
    const days = S.plan.days.map((d) => {
      const es = S.plan.entries.filter((e) => e.date === d);
      const adding = S.adding === d ? `<form class="kplan-add" data-plan-add="${d}">
          <label class="kfield grow"><span>Recipe</span><select name="recipe_id"><option value="">Something else…</option>${options}</select></label>
          <label class="kfield grow"><span>or type it</span><input name="text" placeholder="Leftovers, eating out…"></label>
          <div class="krow"><label class="kfield"><span>Meal</span><select name="slot"><option>dinner</option><option>lunch</option><option>breakfast</option><option>other</option></select></label>
          <label class="kfield"><span>Servings</span><input name="servings" type="number" min="1" step="any" inputmode="decimal" placeholder="as written"></label></div>
          <div class="krow end"><button type="button" class="kbtn" data-plan-cancel>Cancel</button><button type="submit" class="kbtn pri">Add</button></div></form>` : '';
      return `<li class="kday${d === today ? ' today' : ''}"><div class="kday-h"><b>${esc(DAY(d))}</b><button type="button" class="kround sm" data-plan-open="${d}" aria-label="Add a meal on ${esc(DAY(d))}">${svg('add')}</button></div>
        ${es.length ? `<ul class="kmeals">${es.map((e) => `<li>${e.recipe_id ? `<button type="button" class="kmeal" data-go="kitchen/r/${e.recipe_id}">` : '<span class="kmeal free">'}<small>${esc(e.slot)}${e.servings ? ` · ${fmtQty(e.servings)} servings` : ''}</small><span>${esc(e.title)}</span>${e.recipe_id ? '</button>' : '</span>'}
          <button type="button" class="kx" data-plan-del="${e.id}" aria-label="Remove ${esc(e.title)}">${svg('close')}</button></li>`).join('')}</ul>` : ''}${adding}</li>`;
    }).join('');
    const any = S.plan.entries.some((e) => e.recipe_id);
    return `${nav}<ul class="kdays kcard">${days}</ul>
      <div class="krow"><button type="button" class="kbtn pri" data-week-list${any ? '' : ' disabled'}>${svg('shopping_cart')}<span>Add this week's ingredients to the list</span></button></div>`;
  }

  function paint() {
    if (!S.on || !el()) return;
    const focus = document.activeElement?.matches?.('[data-q]') ? document.activeElement.selectionStart : null;
    const [, a, b] = S.route.split('/');
    let body;
    try {
      if (a === 'r') body = recipeHtml();
      else if (a === 'edit') body = editHtml();
      else if (a === 'add') body = addHtml();
      else if (a === 'shop') body = shopHtml();
      else if (a === 'plan') body = planHtml();
      else if (a === 'receipts') body = RX.html(S.route.split('/'));
      else body = recipesHtml();
    } catch (e) {
      // Never leave the previous screen (a "Reading…" spinner) up when this one cannot draw.
      body = `<div class="kerr" role="alert"><p><b>This screen could not be shown: ${esc(String(e?.message || e))}</b></p><div class="krow small"><button type="button" class="kbtn" data-reload>Try again</button></div></div>`;
    }
    // Keep what is being typed in the add box across a repaint.
    const typed = el().querySelector('[data-add] textarea')?.value ?? '';
    el().innerHTML = `<div class="kwrap">${head()}${body}</div>`;
    const ta = el().querySelector('[data-add] textarea'); if (ta && typed) ta.value = typed;
    if (focus !== null) { const q = el().querySelector('[data-q]'); q?.focus(); try { q?.setSelectionRange(focus, focus); } catch { /* type=search */ } }
    void b;
  }

  /* ------------------------------------------------------------- load */

  let qTimer = null;
  async function loadRecipes() {
    const p = new URLSearchParams();
    if (S.q) p.set('q', S.q);
    if (S.tag) p.set('tag', S.tag);
    if (S.fav) p.set('fav', '1');
    try { const d = await call(`/api/v1/kitchen/recipes?${p}`); S.recipes = d.recipes; S.tags = d.tags; S.listErr = null; } catch (e) { S.listErr = e.message; }
    paint();
  }
  async function loadAllRecipes() {
    // The plan's picker needs every recipe, not the filtered list.
    try { const d = await call('/api/v1/kitchen/recipes'); if (!S.q && !S.tag && !S.fav) S.recipes = d.recipes; return d.recipes; } catch { return S.recipes || []; }
  }
  async function loadRecipe(id) {
    if (S.recipe?.id !== Number(id)) { S.recipe = null; S.want = null; }
    S.recipeErr = null; paint();
    try { S.recipe = (await call(`/api/v1/kitchen/recipes/${id}`)).recipe; } catch (e) { S.recipeErr = e.message; }
    paint();
  }
  async function loadDetail() {
    const it = S.shop?.items?.find((i) => i.id === S.editItem);
    S.detailErr = null;
    if (!it?.item_id || !S.shop?.stores) { paint(); return; }
    try { S.detail = await call(`/api/v1/kitchen/items/${it.item_id}`); } catch (e) { S.detailErr = `Prices could not load: ${e.message}`; }
    paint();
  }

  async function loadShop() {
    try { S.shop = await call('/api/v1/kitchen/shopping'); S.shopErr = null; } catch (e) { S.shopErr = e.message; }
    paint();
  }
  async function loadPlan() {
    try {
      const [p, all] = await Promise.all([call(`/api/v1/kitchen/plan?week=${S.week}`), loadAllRecipes()]);
      S.plan = p; S.planRecipes = all; S.planErr = null;
      S.recipes ||= all;
    } catch (e) { S.planErr = e.message; }
    paint();
  }

  function route(r) {
    const [path, params] = splitRoute(r || 'kitchen');
    S.route = path || 'kitchen';
    const [, a, b] = S.route.split('/');
    S.tab = a === 'shop' || a === 'plan' || a === 'receipts' ? a : '';
    if (timer) { clearInterval(timer); timer = null; }
    if (a === 'r' && b) loadRecipe(b);
    else if (a === 'edit') {
      if (b !== 'new') { S.draftDup = null; S.dupAsk = null; }
      if (b === 'new') { if (!S.draft || S.draft.id) { S.draft = S.draft && !S.draft.id ? S.draft : { title: '', ingredients: [], steps: [], tags: [] }; } paint(); }
      else if (S.recipe?.id === Number(b)) { S.draft = { ...S.recipe }; S.draftVia = null; S.draftWarn = []; paint(); }
      else { S.draft = null; paint(); call(`/api/v1/kitchen/recipes/${b}`).then((d) => { S.draft = d.recipe; S.recipe = d.recipe; paint(); }, (e) => say(e.message, true)); }
    } else if (a === 'shop') {
      loadShop();
      // The list is shared: someone else may be ticking things off in the shop.
      timer = setInterval(() => { if (!S.editItem && !document.hidden) loadShop(); }, 15_000);
    } else if (a === 'plan') loadPlan();
    else if (a === 'receipts') RX.route(S.route.split('/'));
    else if (a === 'add') {
      // A share or a Shortcut: read what came, once (the query is dropped so a reload does not repeat it).
      if ([...params.keys()].length) {
        try { history.replaceState(history.state, '', '#kitchen/add'); } catch { /* not in a browser */ }
        resetAdd(); if (!S.importing) closeCrouton();
        S.add.lost = params.get('photo') === 'lost';
        const { link, text } = sharedInput({ url: params.get('url') || '', text: params.get('text') || '', title: params.get('title') || '' });
        S.add.text = link || text;
        paint();
        if (params.get('image')) void nativePhoto(params.get('image'));
        else if (params.get('photo') === '1') void sharedPhoto();
        else if (S.add.text) void submitAdd();
      } else paint();
    }
    else { paint(); loadRecipes(); }
  }

  /* -------------------------------------------------------------- add */

  /** A draft arrived: to the editor, with what it may repeat. */
  function toEditor(d) {
    S.draft = d.draft; S.draftVia = d.via; S.draftWarn = d.warnings || []; S.draftSelf = false;
    S.draftDup = d.duplicates?.length ? { duplicates: d.duplicates, suggested_title: d.suggested_title } : null; S.dupAsk = null;
    resetAdd();
    go('kitchen/edit/new');
  }
  /** Nothing entered is lost: the text and file stay, and the same button tries again. */
  function addFailed(e, link) {
    const manual = !!e.data?.manual || (!!link && e.status !== 400);
    // Room under the link for the page's text, which then keeps the link as its source.
    if (manual && link && S.add.text.trim() === link) S.add.text = `${link}\n\n`;
    S.add = { ...S.add, busy: null, err: e.message, attempts: e.data?.attempts || [], manual, link, tried: true };
    paint();
  }
  const addBusy = (busy) => { S.add = { ...S.add, busy, err: null, attempts: [], manual: false, link: null, tried: false }; paint(); };
  const addSay = (err) => { S.add = { ...S.add, busy: null, err, attempts: [], manual: false, tried: false }; paint(); };
  function dropFiles() {
    if (S.add.thumb) URL.revokeObjectURL(S.add.thumb);
    S.add.files = []; S.add.thumb = null;
  }
  let addRun = 0; // a read still going when the page is cleared must not land in the next one
  function resetAdd() { addRun++; dropFiles(); S.add = freshAdd(); }
  function closeCrouton() {
    if (S.crouton) call(`/api/v1/kitchen/import/crouton/${S.crouton.session}`, { method: 'DELETE' }).catch(() => {});
    S.crouton = null; S.croutonResult = null; S.rb = null; S.pick = {}; S.acceptSane = false; S.cmp = null; S.importErr = null;
  }
  /** Attach what was picked or pasted: one photo or file, or any number of Crouton files. True when it was taken. */
  function attach(files) {
    if (S.add.busy || !files.length) return false;
    const crouton = files.every(isCrouton);
    if (files.length > 1 && !crouton) { addSay('Add one photo or file at a time. Only Crouton exports can be several at once.'); return false; }
    const big = files.find((f) => f.size > (crouton ? CROUTON_MAX : FILE_MAX));
    if (big) { addSay(`${big.name || 'That file'} is too large (${size(big.size)}; the most is ${(crouton ? CROUTON_MAX : FILE_MAX) / 1024 / 1024} MB).`); return false; }
    dropFiles();
    S.add = { ...S.add, files, thumb: /^image\//.test(files[0].type) ? URL.createObjectURL(files[0]) : null, err: null, attempts: [], lost: false };
    paint();
    return true;
  }
  /** The one submit: a Crouton export to its preview; a file with whatever is in the box; else the link or text. */
  async function submitAdd() {
    const A = S.add;
    if (A.busy) return;
    const { link, text } = boxInput(A.text);
    if (A.files.length && A.files.every(isCrouton)) { await readCrouton(A.files); return; }
    if (A.files.length) {
      const body = new FormData();
      // With a file, everything typed goes along: a few words next to a link count too.
      const words = link ? A.text.replace(link, '').trim() : text;
      if (words) body.set('text', words);
      if (link) body.set('url', link);
      body.set('file', A.files[0], A.files[0].name || 'photo.jpg');
      addBusy(/^image\//.test(A.files[0].type) ? 'Reading the photo…' : 'Reading the file…');
      await addCall('/api/v1/kitchen/import/file', { method: 'POST', body }, ADD_DEADLINE_S.file, link);
    } else if (text) {
      addBusy('Reading the text…');
      await addCall('/api/v1/kitchen/import/text', json('POST', { text, url: link || undefined }), ADD_DEADLINE_S.text, link);
    } else if (link) {
      addBusy('Reading the link… (a page that refuses readers takes a little longer)');
      await addCall('/api/v1/kitchen/import/url', json('POST', { url: link }), ADD_DEADLINE_S.link, link);
    } else addSay('Paste a link or the recipe text, or add a photo or file first.');
  }
  /**
   * One add request with a deadline (ADD_DEADLINE_S): past it the request is
   * stopped and the reason shows, never an endless "Reading…".
   */
  async function addCall(path, opts, secs, link) {
    const ctl = new AbortController(), run = addRun;
    const t = setTimeout(() => ctl.abort(), secs * 1000);
    try {
      const d = await call(path, { ...opts, signal: ctl.signal });
      if (run === addRun) toEditor(d);
    } catch (e) {
      if (run === addRun) addFailed(ctl.signal.aborted ? new Error(`Reading it took longer than ${secs} seconds, so casa stopped waiting. Try again, or add it another way.`) : e, link);
    } finally { clearTimeout(t); }
  }
  /** Crouton files → one import preview (docs/kitchen.md "Crouton import"). The box is left for after. */
  async function readCrouton(files) {
    closeCrouton();
    addBusy('Reading the Crouton export…');
    let d = null;
    try {
      for (const file of files) {
        const q = new URLSearchParams({ name: file.name });
        if (d) q.set('session', d.session);
        d = await call(`/api/v1/kitchen/import/crouton?${q}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      }
    } catch (e) { addSay(e.message); return; }
    dropFiles();
    S.add.busy = null; S.crouton = d;
    paint();
  }
  /** A photo shared through the CasaHub share extension: the app hands it over its `casa` bridge. */
  async function nativePhoto(id) {
    const bridge = globalThis.webkit?.messageHandlers?.casa;
    if (!bridge) { await lostPhoto(); return; }
    S.add = { ...S.add, busy: 'Getting the shared photo…' }; paint();
    const got = await new Promise((resolve) => {
      const done = (v) => { clearTimeout(t); removeEventListener('casa:sharedimage', on); resolve(v); };
      const on = () => { const m = globalThis.casaSharedImage; if (m && m.id === id) done(m); };
      const t = setTimeout(() => done({ id, error: 'The app did not hand over the photo in time.' }), 10_000);
      addEventListener('casa:sharedimage', on);
      try { bridge.postMessage({ type: 'sharedImage', id }); } catch (e) { done({ id, error: String(e?.message || e) }); }
    });
    if (!got.base64) {
      addSay(`The shared photo could not be read: ${got.error || 'the app sent nothing'}. Add it again with Photo or file.`);
      return;
    }
    const bytes = Uint8Array.from(atob(got.base64), (c) => c.charCodeAt(0));
    S.add.busy = null;
    if (attach([new File([bytes], 'Shared photo.jpg', { type: got.type || 'image/jpeg' })])) await submitAdd();
  }

  /** A picture shared into casa: the service worker kept it in the share inbox (web/sw.js). */
  /** The shared picture is gone: say so, and still read the link that came with it. */
  async function lostPhoto() {
    S.add.lost = true; paint();
    if (S.add.text) await submitAdd();
  }
  async function sharedPhoto() {
    let res = null;
    try { const c = await caches.open('share-inbox'); res = await c.match('/share/kitchen/photo'); if (res) await c.delete('/share/kitchen/photo'); } catch { res = null; }
    if (!res) { await lostPhoto(); return; }
    const blob = await res.blob();
    if (attach([new File([blob], 'Shared photo.jpg', { type: blob.type || 'image/jpeg' })])) await submitAdd();
  }

  /* ----------------------------------------------------------- events */

  const form = (f) => Object.fromEntries(new FormData(f).entries());

  async function onClick(ev) {
    const t = ev.target;
    if (t.closest('[data-back]')) {
      // Explicit targets, not history.back(): a link straight to a recipe must not leave casa.
      const [, a, b] = S.route.split('/');
      S.note = null;
      go(a === 'receipts' ? RX.back(S.route.split('/')) : a === 'edit' && b !== 'new' ? `kitchen/r/${b}` : 'kitchen');
      return;
    }
    const g = t.closest('[data-go]');
    if (g) { S.note = null; go(g.dataset.go); return; }
    if (t.closest('[data-reload]')) { route(S.route); return; }
    if (t.closest('[data-add-remove]') && !S.add.busy) { dropFiles(); S.add = { ...S.add, err: null, attempts: [] }; paint(); return; }
    if (t.closest('[data-add-self]') && !S.add.busy) {
      // The editor with what was entered; the add page keeps it too until the recipe is saved.
      const { link, text } = boxInput(S.add.text);
      S.draft = { title: '', ingredients: [], steps: [], tags: [], source_url: link, source_type: link ? 'url' : 'manual', notes: text.slice(0, NOTES_MAX) };
      S.draftVia = null; S.draftDup = null; S.dupAsk = null;
      S.draftWarn = [...(text ? [`Your text is in Notes below: move the ingredients and steps into their boxes.${text.length > NOTES_MAX ? ` Notes hold ${NOTES_MAX} characters, so the end of it is left out.` : ''}`] : []),
        ...(S.add.files.length ? ['Your file is still on the Add a recipe page until you save.'] : [])];
      S.draftSelf = true;
      go('kitchen/edit/new'); return;
    }
    if (t.closest('[data-crouton-close]')) {
      const done = !!S.croutonResult && !S.add.text.trim();
      closeCrouton();
      if (done) go('kitchen'); else paint();
      return;
    }
    if (t.closest('[data-crouton-rebuild]') && S.crouton) {
      try {
        S.importErr = null;
        S.rb = await call(`/api/v1/kitchen/import/crouton/${S.crouton.session}/rebuild`, json('POST', { force: !!S.rb }));
        paint(); setTimeout(pollRebuild, 800);
      } catch (e) { S.importErr = e.message; paint(); }
      return;
    }
    const cmp = t.closest('[data-crouton-compare]');
    if (cmp && S.crouton) {
      S.cmp = { loading: true, original: {} }; paint();
      try { S.cmp = await call(`/api/v1/kitchen/import/crouton/${S.crouton.session}/item/${encodeURIComponent(cmp.dataset.croutonCompare)}`); } catch (e) { S.cmp = null; S.importErr = e.message; }
      paint(); return;
    }
    if (t.closest('[data-crouton-compare-close]')) { S.cmp = null; paint(); return; }
    if (t.closest('[data-crouton-go]') && S.crouton && !S.importing) {
      S.importing = true; S.importErr = null; paint();
      try {
        S.croutonResult = await call(`/api/v1/kitchen/import/crouton/${S.crouton.session}/commit`, json('POST', { choices: S.pick, accept_sane: S.acceptSane }));
        S.rb = null; S.pick = {}; S.acceptSane = false; S.cmp = null;
        S.crouton = null; S.recipes = null;
      } catch (e) { S.importErr = e.message; }
      S.importing = false; paint();
      return;
    }
    if (S.route.startsWith('kitchen/receipts') && await RX.onClick(ev)) return;
    const f = t.closest('[data-filter]');
    if (f) {
      const v = f.dataset.filter;
      S.fav = v === 'fav' ? !S.fav : false;
      S.tag = v.startsWith('tag:') ? (S.tag === v.slice(4) ? '' : v.slice(4)) : '';
      loadRecipes(); return;
    }
    const r = S.recipe;
    if (t.closest('[data-zoom]') && r?.photo) {
      const id = r.id;
      openLightbox(photoUrl(r.photo), {
        // Turn a photo whose pixels are sideways; the old file is kept on the server.
        onRotate: async (deg) => {
          try {
            const d = await call(`/api/v1/kitchen/recipes/${id}/photo/rotate`, json('POST', { deg }));
            if (S.recipe?.id === id) { S.recipe = d.recipe; S.recipes = null; paint(); }
            return photoUrl(d.recipe.photo);
          } catch (e) { say(e.message, true); throw e; }
        },
      });
      return;
    }
    if (t.closest('[data-share]') && r) { void SH.tap(); return; }
    if (t.closest('[data-fav]') && r) {
      try { const d = await call(`/api/v1/kitchen/recipes/${r.id}/favourite`, json('PUT', { on: !r.fav })); r.fav = d.fav; paint(); } catch (e) { say(e.message, true); }
      return;
    }
    const sv = t.closest('[data-serv]');
    if (sv && r) {
      const cur = S.want ?? r.servings;
      S.want = sv.dataset.serv === 'reset' ? null : Math.max(1, cur + Number(sv.dataset.serv));
      if (S.want === r.servings) S.want = null;
      paint(); return;
    }
    if (t.closest('[data-to-list]') && r) {
      const want = S.want ?? r.servings ?? null;
      const f = factorFor(r.servings, want);
      S.note = null; paint();
      picker = openPicker({
        rows: (r.ingredients || []).map((i, index) => ({ index, raw: i.raw, grp: i.grp || null, line: shownHtml(i, f) })),
        marks: call(`/api/v1/kitchen/recipes/${r.id}/on-list`).then((d) => Object.fromEntries(d.on_list
          .filter((o) => r.ingredients[o.index]?.raw === o.raw)
          .map((o) => [o.index, ['On your list', o.rows.map((x) => [amount(x.qty, null, x.unit), x.store].filter(Boolean).join(', ')).filter(Boolean).join(' + ')].filter(Boolean).join(': ')]))),
        onAdd: async (rows) => {
          try {
            const d = await call('/api/v1/kitchen/shopping/from-recipe', json('POST', { recipe_id: r.id, servings: want, ingredients: rows.map(({ index, raw }) => ({ index, raw })) }));
            S.shop = d;
            say(`Added to the shopping list: ${d.added} new, ${d.merged} merged with what was there.`);
          } catch (e) {
            // Edited meanwhile: fetch it again so the next pick shows the current lines.
            if (e.status === 409 && S.recipe?.id === r.id) void loadRecipe(r.id);
            throw e;
          }
        },
      });
      return;
    }
    if (t.closest('[data-read-photo]') && r && S.reading !== r.id) {
      S.reading = r.id; paint();
      try {
        const d = await call(`/api/v1/kitchen/recipes/${r.id}/read-photo`, { method: 'POST' });
        S.recipe = d.recipe; S.recipes = null;
        say(d.state === 'filled' ? `Read ${d.filled.join(' and ')} from the photo: check the quantities.` : `Could not read it: ${d.reason}`, d.state !== 'filled');
      } catch (e) { say(e.message, true); }
      S.reading = null; paint();
      return;
    }
    if (t.closest('[data-delete]') && r) {
      if (!(await ask(`Delete “${r.title}” for everyone? Planned meals keep its name.`, 'Delete'))) return;
      try { await call(`/api/v1/kitchen/recipes/${r.id}`, { method: 'DELETE' }); S.recipe = null; S.recipes = null; S.note = { text: `Deleted “${r.title}”.`, bad: false, carry: true }; go('kitchen'); }
      // The button is at the foot of the recipe and the note at its head: bring the reason into view.
      catch (e) { say(`Could not delete “${r.title}”: ${e.message}`, true); el().querySelector('.knote')?.scrollIntoView({ block: 'center' }); }
      return;
    }
    const df = t.closest('[data-dup-fill]');
    if (df && S.draft) {
      try {
        const d = await call(`/api/v1/kitchen/recipes/${df.dataset.dupFill}/fill`, json('POST', { draft: { ...S.draft, ...draftBody() } }));
        S.recipe = d.recipe; S.draft = null; if (S.draftSelf) { S.draftSelf = false; resetAdd(); } S.draftDup = null; S.dupAsk = null; S.recipes = null;
        S.note = { text: `Filled in its ${d.filled.length ? d.filled.join(' and ') : 'missing details'}.${d.warnings?.length ? ` ${d.warnings.join(' ')}` : ''}`, bad: !!d.warnings?.length, carry: true };
        go(`kitchen/r/${d.recipe.id}`);
      } catch (e) { say(e.message, true); }
      return;
    }
    const ds = t.closest('[data-dup-save]');
    if (ds && S.draft) { await saveDraft(ds.dataset.dupSave ? { title: ds.dataset.dupSave } : {}, 'allow'); return; }
    if (t.closest('[data-cancel]')) { const id = S.draft?.id, self = S.draftSelf; S.draft = null; S.draftSelf = false; go(id ? `kitchen/r/${id}` : self ? 'kitchen/add' : 'kitchen'); return; }
    const ck = t.closest('[data-check]');
    if (ck && S.shop) {
      const id = Number(ck.dataset.check);
      const it = S.shop.items.find((i) => i.id === id);
      if (!it) return;
      it.checked = !it.checked; paint(); // at once; the server answer replaces it
      try { S.shop = await call(`/api/v1/kitchen/shopping/${id}`, json('PATCH', { checked: it.checked })); paint(); } catch (e) { it.checked = !it.checked; say(e.message, true); }
      return;
    }
    const itm = t.closest('[data-item]');
    if (itm) { const id = Number(itm.dataset.item); S.editItem = S.editItem === id ? null : id; S.hist = null; paint(); if (S.editItem) loadDetail(); return; }
    const sc = t.closest('[data-store]');
    if (sc) { S.store = sc.dataset.store; paint(); return; }
    if (t.closest('[data-manage]')) { S.manage = !S.manage; paint(); return; }
    const sd = t.closest('[data-store-del]');
    if (sd) {
      const s = S.shop?.stores?.find((x) => String(x.id) === sd.dataset.storeDel);
      if (!(await ask(`Remove ${s?.name ?? 'this store'}? Its items move to Anywhere.`, 'Remove'))) return;
      try { await call(`/api/v1/kitchen/stores/${sd.dataset.storeDel}`, { method: 'DELETE' }); if (S.store === sd.dataset.storeDel) S.store = ''; await loadShop(); } catch (e) { say(e.message, true); }
      return;
    }
    const mt = t.closest('[data-match]');
    if (mt) {
      const body = mt.dataset.to ? { item_id: Number(mt.dataset.to) } : mt.dataset.new !== undefined ? { new_item: { name: mt.dataset.new, category: mt.dataset.cat || undefined } } : { free: true };
      mt.disabled = true;
      try { S.shop = await call(`/api/v1/kitchen/shopping/${mt.dataset.match}/match`, json('POST', body)); paint(); } catch (e) { say(e.message, true); }
      return;
    }
    const mv = t.closest('[data-store-move]');
    if (mv) {
      try { S.shop = await call(`/api/v1/kitchen/shopping/${mv.dataset.storeMove}`, json('PATCH', { store_id: mv.dataset.to ? Number(mv.dataset.to) : null })); paint(); } catch (e) { say(e.message, true); }
      return;
    }
    const al = t.closest('[data-store-also]');
    if (al) {
      try { S.shop = await call(`/api/v1/kitchen/shopping/${al.dataset.storeAlso}/also`, json('POST', { store_id: Number(al.dataset.to) })); paint(); } catch (e) { say(e.message, true); }
      return;
    }
    const use = t.closest('[data-use]');
    if (use) {
      const [id, store, product] = use.dataset.use.split(':');
      try { S.shop = await call(`/api/v1/kitchen/shopping/${id}`, json('PATCH', { store_id: Number(store), ...(product ? { product_id: Number(product) } : {}) })); paint(); } catch (e) { say(e.message, true); }
      return;
    }
    const hs = t.closest('[data-hist]');
    if (hs) {
      const id = Number(hs.dataset.hist);
      if (S.hist?.id === id) { S.hist = null; paint(); return; }
      try { S.hist = { id, list: (await call(`/api/v1/kitchen/shopping/${id}/history`)).history }; } catch (e) { S.hist = { id, list: [], err: e.message }; }
      paint();
      return;
    }
    const del = t.closest('[data-item-del]');
    if (del) {
      try { S.shop = await call(`/api/v1/kitchen/shopping/${del.dataset.itemDel}`, { method: 'DELETE' }); S.editItem = null; paint(); } catch (e) { say(e.message, true); }
      return;
    }
    if (t.closest('[data-clear]')) {
      try { S.shop = await call('/api/v1/kitchen/shopping/clear-checked', json('POST')); paint(); } catch (e) { say(e.message, true); }
      return;
    }
    const wk = t.closest('[data-week]');
    if (wk) { S.week = addDays(S.week, Number(wk.dataset.week)); S.plan = null; S.adding = null; paint(); loadPlan(); return; }
    const po = t.closest('[data-plan-open]');
    if (po) { S.adding = S.adding === po.dataset.planOpen ? null : po.dataset.planOpen; paint(); return; }
    if (t.closest('[data-plan-cancel]')) { S.adding = null; paint(); return; }
    const pd = t.closest('[data-plan-del]');
    if (pd) {
      try { await call(`/api/v1/kitchen/plan/${pd.dataset.planDel}`, { method: 'DELETE' }); loadPlan(); } catch (e) { say(e.message, true); }
      return;
    }
    if (t.closest('[data-week-list]')) {
      try { const d = await call('/api/v1/kitchen/plan/to-shopping', json('POST', { week: S.week })); S.shop = d; say(`Added ${d.recipes} recipe${d.recipes === 1 ? '' : 's'} to the list: ${d.added} new items, ${d.merged} merged.`); } catch (e) { say(e.message, true); }
    }
  }

  /** The editor's fields as a recipe body. */
  function draftBody() {
    const f = el().querySelector('[data-edit]');
    if (!f) return {};
    const v = form(f);
    return {
      title: v.title, servings: v.servings || null, prep_min: v.prep_min || null, cook_min: v.cook_min || null,
      total_min: S.draft?.total_min ?? null,
      tags: String(v.tags || '').split(',').map((x) => x.trim()).filter(Boolean),
      source_url: v.source_url || null, description: v.description || null, notes: v.notes || null,
      ingredients: textToLines(v.ingredients, 'raw'), steps: textToLines(v.steps, 'text'),
      source_type: S.draft?.source_type || 'manual', yield_text: S.draft?.yield_text ?? null,
    };
  }
  /** Save the editor. A new recipe asks first when it would repeat one (409 → the choices in dupHtml). */
  async function saveDraft(over, onDup) {
    const body = { ...draftBody(), ...over };
    const id = S.draft?.id;
    if (!id && S.draft?.image_url) body.image_url = S.draft.image_url;
    if (!id) body.on_duplicate = onDup;
    if (over.title && S.draft) S.draft = { ...S.draft, ...body };
    S.saving = true; paint();
    try {
      const d = await call(id ? `/api/v1/kitchen/recipes/${id}` : '/api/v1/kitchen/recipes', json(id ? 'PUT' : 'POST', body));
      S.recipe = d.recipe; S.draft = null; if (S.draftSelf) { S.draftSelf = false; resetAdd(); } S.draftDup = null; S.dupAsk = null; S.recipes = null; S.want = null;
      S.note = d.warnings?.length ? { text: d.warnings.join(' '), bad: true } : { text: 'Saved.', bad: false };
      S.saving = false;
      go(`kitchen/r/${d.recipe.id}`);
      return;
    } catch (e) {
      if (e.status === 409 && e.data?.duplicates) { S.draft = { ...S.draft, ...body }; S.dupAsk = e.data; S.note = null; try { el().scrollTo?.(0, 0); } catch { /* */ } }
      else say(e.message, true);
    }
    S.saving = false; paint();
  }

  async function onSubmit(ev) {
    const f = ev.target;
    ev.preventDefault();
    if (S.route.startsWith('kitchen/receipts') && await RX.onSubmit(ev)) return;
    if (f.matches('[data-add-in]')) { S.add.text = f.input.value; await submitAdd(); return; }
    if (f.matches('[data-edit]')) { await saveDraft({}, 'ask'); return; }
    if (f.matches('[data-add]')) {
      const text = f.text.value.trim();
      if (!text) return;
      const store = S.store && S.store !== 'none' && S.shop?.stores?.some((s) => String(s.id) === S.store) ? Number(S.store) : null;
      try { const d = await call('/api/v1/kitchen/shopping', json('POST', { text, ...(store ? { store_id: store } : {}) })); S.shop = d; f.text.value = ''; S.note = null; paint(); el().querySelector('[data-add] textarea')?.focus(); } catch (e) { say(e.message, true); }
      return;
    }
    if (f.matches('[data-item-edit]')) {
      const v = form(f);
      try {
        S.shop = await call(`/api/v1/kitchen/shopping/${f.dataset.itemEdit}`, json('PATCH', { name: v.name, qty: v.qty === '' ? null : Number(v.qty), unit: v.unit || null, category: v.category }));
        S.editItem = null; paint();
      } catch (e) { say(e.message, true); }
      return;
    }
    if (f.matches('[data-store-add]')) {
      const v = form(f);
      try { await call('/api/v1/kitchen/stores', json('POST', { name: v.name })); f.reset(); await loadShop(); say(`Added ${v.name}.`); } catch (e) { say(e.message, true); }
      return;
    }
    if (f.matches('[data-price-add]')) {
      const v = form(f);
      try {
        S.detail = await call('/api/v1/kitchen/products', json('POST', { item_id: Number(f.dataset.priceAdd), store_id: Number(v.store_id), label: v.label, price: v.price }));
        f.reset(); await loadShop();
      } catch (e) { say(e.message, true); }
      return;
    }
    if (f.matches('[data-plan-add]')) {
      const v = form(f);
      const body = { date: f.dataset.planAdd, slot: v.slot, servings: v.servings || null, ...(v.recipe_id ? { recipe_id: Number(v.recipe_id) } : { text: v.text }) };
      try { await call('/api/v1/kitchen/plan', json('POST', body)); S.adding = null; loadPlan(); } catch (e) { say(e.message, true); }
      return;
    }
    if (f.matches('[data-plan-it]') && S.recipe) {
      const date = f.date.value;
      try {
        await call('/api/v1/kitchen/plan', json('POST', { date, slot: 'dinner', recipe_id: S.recipe.id, servings: S.want ?? null }));
        say(`Planned for ${DAY(date)}.`);
      } catch (e) { say(e.message, true); }
    }
  }

  async function onChange(ev) {
    const t = ev.target;
    if (S.route.startsWith('kitchen/receipts') && await RX.onChange(ev)) return;
    if (t.matches('[data-crouton-pick]')) { S.pick[t.dataset.croutonPick] = t.checked ? 'rebuilt' : 'original'; paint(); return; }
    if (t.matches('[data-crouton-sane]')) { S.acceptSane = t.checked; paint(); return; }
    if (t.matches('[data-add-file]')) { const files = [...(t.files || [])]; t.value = ''; attach(files); return; }
    if (t.matches('[data-photo]') && t.files?.[0] && S.recipe) {
      const file = t.files[0];
      say('Uploading the photo…');
      try {
        const d = await call(`/api/v1/kitchen/recipes/${S.recipe.id}/photo`, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
        S.recipe = d.recipe; S.recipes = null; S.note = null; paint();
      } catch (e) { say(e.message, true); }
    }
  }

  function onInput(ev) {
    const t = ev.target;
    if (S.route.startsWith('kitchen/receipts') && RX.onInput(ev)) return;
    if (t.matches('[data-add-in] textarea')) { S.add.text = t.value; return; }
    if (t.matches('[data-q]')) {
      S.q = t.value;
      clearTimeout(qTimer);
      qTimer = setTimeout(loadRecipes, 200);
    }
    if (t.matches('[data-add] textarea')) { t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, 160)}px`; }
  }

  function onKey(ev) {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches?.('[data-zoom]')) { ev.preventDefault(); ev.target.click(); return; }
    // Enter adds (Shift+Enter is a new line for several items at once).
    if (ev.key === 'Enter' && !ev.shiftKey && ev.target.matches('[data-add] textarea')) { ev.preventDefault(); ev.target.form.requestSubmit(); }
  }

  /** A screenshot pasted on the Add page is attached like a picked photo. */
  function onPaste(ev) {
    if (!S.route.startsWith('kitchen/add') || S.add.busy || S.crouton || S.croutonResult) return;
    const item = [...(ev.clipboardData?.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (!file) return;
    ev.preventDefault();
    attach([file]);
  }

  let wired = null;
  function wire() {
    const h = el();
    if (!h || wired === h) return;
    wired = h;
    h.addEventListener('click', onClick);
    h.addEventListener('submit', onSubmit);
    h.addEventListener('change', onChange);
    h.addEventListener('input', onInput);
    h.addEventListener('keydown', onKey);
    h.addEventListener('paste', onPaste);
  }

  return {
    show(r) {
      S.on = true;
      if (r !== S.route) SH.stop();
      picker?.close(); picker = null;
      wire();
      const prev = S.route;
      // A note about what was just done (`carry`) survives the one move it was made for.
      if (r !== prev || !S.on) S.note = S.note?.carry ? { ...S.note, carry: false } : (r.startsWith('kitchen/r/') && prev.startsWith('kitchen/edit')) || (r.startsWith('kitchen/receipts') && prev.startsWith('kitchen/receipts')) ? S.note : null;
      route(r);
    },
    hide() {
      S.on = false;
      SH.stop();
      picker?.close(); picker = null;
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}
