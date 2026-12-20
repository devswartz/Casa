/*
 * Lab → Docs: a phone-first reader for markdown (docs/docs-reader.md).
 *
 *   #docs                      the list: recent, search, every doc by source
 *   #docs/<root>/<path>[#sec]  one document (case preserved, unlike other routes)
 *
 * Reading aids: a collapsible outline (some docs are 1,300 lines), find in
 * document with next/previous, copy link, the scroll position per document
 * remembered on this device, and a recent list. Rendering is docs-md.js;
 * data is GET /api/v1/docs, /api/v1/docs/file (src/docs-routes.ts).
 *
 * FAILS VISIBLY: an unreadable list or document says why and offers Retry; an
 * empty list is only ever shown when the server really answered with none.
 */
import { esc, renderDoc } from './docs-md.js?v=122';

const RECENT_KEY = 'casa.docs.recent';
const SCROLL_KEY = 'casa.docs.scroll';
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: reading still works */ } };

export const docsRecent = () => read(RECENT_KEY, []);
export function noteRecent(id, title, now = Date.now()) {
  const list = [{ id, title, at: now }, ...docsRecent().filter((r) => r.id !== id)].slice(0, 8);
  write(RECENT_KEY, list);
  return list;
}
export const docsScroll = (id) => read(SCROLL_KEY, {})[id] || 0;
export function saveScroll(id, y) {
  const all = read(SCROLL_KEY, {});
  delete all[id];
  all[id] = Math.round(y);              // re-insert: insertion order = recency
  for (const k of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - 80))) delete all[k];
  write(SCROLL_KEY, all);
}

/** "docs/repo/a.md#sec" -> { id, frag } | null (list). Tolerates an encoded hash. */
export function parseDocsRoute(route) {
  const m = /^docs(?:\/([^#]*))?(?:#(.*))?$/i.exec(String(route || '').replace(/^#/, ''));
  if (!m || !m[1]) return null;
  let id = m[1]; let frag = m[2] || '';
  try { id = decodeURIComponent(id); frag = decodeURIComponent(frag); } catch { /* keep raw */ }
  return { id, frag };
}

const ago = (ms, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 60) return `${Math.round(s / 86400)} d ago`;
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
};
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

export function docsListHtml(data, { recent = [], q = '', now = Date.now() } = {}) {
  const needle = q.trim().toLowerCase();
  const docs = data.docs.filter((d) => !needle || `${d.title} ${d.path} ${d.source || ''}`.toLowerCase().includes(needle));
  const row = (d) => `<a class="drow" href="#docs/${d.id.split('/').map(encodeURIComponent).join('/')}">
      <b>${esc(d.title)}</b>
      <s>${esc(d.path)}${d.source ? ` · from ${esc(d.source)}` : ''}</s>
      <span>${esc(ago(d.published_at || d.mtime, now))} · ${kb(d.size)}</span></a>`;
  const known = new Map(data.docs.map((d) => [d.id, d]));
  const rec = needle ? [] : recent.filter((r) => known.has(r.id)).slice(0, 5).map((r) => known.get(r.id));
  const down = data.roots.filter((r) => !r.ok).map((r) => `<p class="derr">${esc(r.label)} is not readable on this server.</p>`).join('');
  const groups = data.roots.map((r) => ({ r, items: docs.filter((d) => d.root === r.key) })).filter((g) => g.items.length);
  return `${down}${rec.length ? `<h3>Recent</h3><div class="dlist">${rec.map(row).join('')}</div>` : ''}
    ${groups.map((g) => `<h3>${esc(g.r.label)} <i>${g.items.length}</i></h3><div class="dlist">${g.items.map(row).join('')}</div>`).join('')}
    ${!groups.length ? `<p class="empty">${needle ? 'No document matches.' : 'No documents yet.'}</p>` : ''}
    ${data.truncated ? '<p class="derr">The list was cut short (too many files).</p>' : ''}`;
}

export function docBodyHtml(doc) {
  const r = renderDoc(doc.text, { id: doc.id });
  return { ...r, html: `<article class="dmd">${r.html}</article>` };
}

export function outlineHtml(outline) {
  const min = Math.min(...outline.map((o) => o.level));
  return outline.map((o) => `<a data-jump="${esc(o.id)}" href="#docs-anchor" style="padding-left:${12 + (o.level - min) * 14}px">${esc(o.text)}</a>`).join('');
}

/** Wrap each match of `q` in a text node under `root` with <mark>; returns the marks. */
export function highlight(root, q) {
  const marks = [];
  if (!q || q.length < 2) return marks;
  const needle = q.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement?.closest('script,style,mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.toLowerCase().includes(needle)) nodes.push(n);
  for (const n of nodes) {
    const text = n.nodeValue; const low = text.toLowerCase();
    const frag = document.createDocumentFragment(); let at = 0; let i;
    while ((i = low.indexOf(needle, at)) >= 0) {
      if (i > at) frag.append(text.slice(at, i));
      const m = document.createElement('mark'); m.textContent = text.slice(i, i + needle.length); frag.append(m); marks.push(m);
      at = i + needle.length;
    }
    frag.append(text.slice(at));
    n.replaceWith(frag);
  }
  return marks;
}

export function createDocs({ host, apiJson, go }) {
  const S = { q: '', data: null, err: null, doc: null, loaded: null, marks: [], at: -1, scrollT: 0, token: 0 };
  let onScroll = null;
  const el = () => host();

  const toast = (t) => {
    let b = el().querySelector('.dtoast');
    if (!b) { b = document.createElement('div'); b.className = 'dtoast'; el().append(b); }
    b.textContent = t; b.classList.add('on');
    clearTimeout(S.toastT); S.toastT = setTimeout(() => b.classList.remove('on'), 1800);
  };
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Link copied'); return; } catch { /* fall through */ }
    const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
    try { document.execCommand('copy'); toast('Link copied'); } catch { toast(text); }
    t.remove();
  }
  const linkFor = (id, frag) => `${location.origin}/#docs/${id}${frag ? `#${frag}` : ''}`;

  // ------------------------------------------------------------- list ---
  async function showList() {
    const tok = ++S.token; S.doc = null;
    const paint = () => {
      const list = el().querySelector('[data-dlist]');
      if (!list) return;
      list.innerHTML = S.err ? `<p class="derr">${esc(S.err)} <button type="button" data-retry>Retry</button></p>`
        : S.data ? docsListHtml(S.data, { recent: docsRecent(), q: S.q }) : '<p class="empty">loading…</p>';
    };
    el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Lab</button><b>Docs</b></div>
      <div class="dsearch"><input type="search" data-q placeholder="Search documents" value="${esc(S.q)}" autocapitalize="none" autocomplete="off"></div>
      <div data-dlist></div>`;
    paint();
    try { S.data = await apiJson('/api/v1/docs'); S.err = null; } catch (e) { S.err = /404/.test(e.message) ? 'Docs is not available to you.' : `Could not load the document list: ${e.message}`; }
    if (tok === S.token) paint();
  }

  // -------------------------------------------------------------- doc ---
  async function showDoc({ id, frag }) {
    const tok = ++S.token;
    window.removeEventListener('scroll', onScroll || (() => {}));
    if (S.doc?.id !== id) {
      S.doc = null; S.marks = []; S.at = -1;
      el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Docs</button><b>${esc(id.split('/').pop())}</b></div><p class="empty">loading…</p>`;
      let doc;
      try { doc = await apiJson('/api/v1/docs/file?id=' + encodeURIComponent(id)); } catch (e) {
        if (tok !== S.token) return;
        el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Docs</button><b>${esc(id.split('/').pop())}</b></div>
          <p class="derr">${/404/.test(e.message) ? 'That document is not available (moved, too large, or not allowed).' : `Could not load it: ${esc(e.message)}`}
          <button type="button" data-retry>Retry</button></p>`;
        return;
      }
      if (tok !== S.token) return;
      const body = docBodyHtml(doc);
      S.doc = { ...doc, ...body };
      noteRecent(id, doc.title);
    }
    const d = S.doc;
    const meta = [d.source ? `from ${d.source}` : '', ago(d.published_at || d.mtime), `${Math.max(1, Math.round(d.words / 230))} min read`].filter(Boolean).join(' · ');
    el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Docs</button><b>${esc(d.title)}</b>
        <span class="dact">${d.outline.length > 2 ? '<button type="button" data-toc>Outline</button>' : ''}<button type="button" data-find>Find</button><button type="button" data-copy>Link</button></span></div>
      <div class="dtoc" data-tocbox hidden>${outlineHtml(d.outline)}</div>
      <div class="dfind" data-findbox hidden><input type="search" data-fq placeholder="Find in document" autocapitalize="none" autocomplete="off">
        <span data-fcount></span><button type="button" data-fprev aria-label="Previous">↑</button><button type="button" data-fnext aria-label="Next">↓</button></div>
      <p class="dmeta">${esc(meta)} · <span>${esc(d.id)}</span></p>
      <div data-dbody>${d.html}</div>`;
    onScroll = () => { clearTimeout(S.scrollT); S.scrollT = setTimeout(() => { if (S.doc?.id === id) saveScroll(id, window.scrollY); }, 250); };
    window.addEventListener('scroll', onScroll, { passive: true });
    requestAnimationFrame(() => {
      if (frag) jump(frag); else window.scrollTo(0, docsScroll(id));
    });
  }

  function jump(slug) {
    const t = el().querySelector(`[id="${CSS.escape(slug)}"]`);
    if (!t) return false;
    const bar = el().querySelector('.dbar');
    window.scrollTo({ top: t.getBoundingClientRect().top + window.scrollY - (bar ? bar.offsetHeight : 0) - 8 });
    return true;
  }

  function find(q) {
    const body = el().querySelector('[data-dbody]');
    if (!body || !S.doc) return;
    body.innerHTML = S.doc.html;                          // clean copy: marks never nest
    S.marks = highlight(body, q); S.at = -1;
    step(1);
  }
  function step(dir) {
    const c = el().querySelector('[data-fcount]');
    if (!S.marks.length) { if (c) c.textContent = el().querySelector('[data-fq]')?.value.length >= 2 ? 'none' : ''; return; }
    S.marks[S.at]?.classList.remove('cur');
    S.at = (S.at + dir + S.marks.length) % S.marks.length;
    const m = S.marks[S.at]; m.classList.add('cur');
    const bar = el().querySelector('.dbar'); const fb = el().querySelector('[data-findbox]');
    window.scrollTo({ top: m.getBoundingClientRect().top + window.scrollY - (bar?.offsetHeight || 0) - (fb?.offsetHeight || 0) - 80 });
    if (c) c.textContent = `${S.at + 1}/${S.marks.length}`;
  }

  // ------------------------------------------------------------ events ---
  function wire() {
    const root = el();
    if (root.dataset.dwired) return;
    root.dataset.dwired = '1';
    root.addEventListener('click', (ev) => {
      const t = ev.target;
      if (t.closest('[data-back]')) { ev.preventDefault(); go(S.doc ? 'docs' : 'lab'); return; }
      if (t.closest('[data-retry]')) { S.err = null; S.doc = null; route(location.hash.slice(1), true); return; }
      if (t.closest('[data-toc]')) { root.querySelector('[data-tocbox]').hidden = !root.querySelector('[data-tocbox]').hidden; return; }
      if (t.closest('[data-find]')) {
        const b = root.querySelector('[data-findbox]'); b.hidden = !b.hidden;
        if (!b.hidden) root.querySelector('[data-fq]').focus(); else find('');
        return;
      }
      if (t.closest('[data-fnext]')) { step(1); return; }
      if (t.closest('[data-fprev]')) { step(-1); return; }
      if (t.closest('[data-copy]')) { void copy(linkFor(S.doc.id, '')); return; }
      const j = t.closest('[data-jump]');
      if (j) { ev.preventDefault(); root.querySelector('[data-tocbox]').hidden = true; jump(j.dataset.jump); return; }
      const a = t.closest('a[data-anchor]');
      if (a) {
        ev.preventDefault();
        jump(a.dataset.anchor);
        if (a.classList.contains('hlink')) void copy(linkFor(S.doc.id, a.dataset.anchor));
        return;
      }
      const dl = t.closest('a[data-frag]');
      if (dl && dl.dataset.frag) { ev.preventDefault(); go(`${dl.getAttribute('href').slice(1)}#${dl.dataset.frag}`); }
    });
    root.addEventListener('input', (ev) => {
      if (ev.target.matches('[data-q]')) { S.q = ev.target.value; const l = root.querySelector('[data-dlist]'); if (S.data) l.innerHTML = docsListHtml(S.data, { recent: docsRecent(), q: S.q }); }
      if (ev.target.matches('[data-fq]')) { clearTimeout(S.findT); const v = ev.target.value; S.findT = setTimeout(() => find(v), 150); }
    });
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && ev.target.matches('[data-fq]')) { ev.preventDefault(); step(ev.shiftKey ? -1 : 1); }
    });
  }

  function route(r, force = false) {
    wire();
    const p = parseDocsRoute(r);
    if (!p) { window.removeEventListener('scroll', onScroll || (() => {})); return showList(); }
    if (!force && S.doc?.id === p.id && el().querySelector('[data-dbody]')) { if (p.frag) jump(p.frag); return; }
    return showDoc(p);
  }

  return { show: route, hide() { window.removeEventListener('scroll', onScroll || (() => {})); S.token++; }, state: S };
}
