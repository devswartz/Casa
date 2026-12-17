/*
 * The Library's viewers and list helpers (docs/library.md), shared by the
 * app page (library-view.js) and the open share page (library-share.js).
 *
 *   model / cad  -> three.js (web/assets/vendor/three-viewer.js, loaded only here)
 *   dxf / svg    -> a pan/zoom drawing (an <img>, so a drawing can never run script)
 *   markdown     -> rendered (marked + DOMPurify, both vendored) with a Source toggle and Copy
 *   html         -> a sandboxed <iframe> (no same-origin, no network: src/library-routes.ts HTML_CSP), Rendered / Source / Open full screen
 *   image, pdf   -> inline;  anything else -> Download
 *
 * FAILS VISIBLY: no WebGL, a failed conversion, a file that will not parse —
 * each shows what went wrong plus Download, never an empty box.
 */
import { wirePhotos } from './photo-viewer.js?v=103';
import { mediaViewer, textViewer, archiveViewer } from './library-readers.js?v=103';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const CATS = [['all', 'All'], ['drawing', 'Drawings'], ['cad', 'CAD'], ['image', 'Images'], ['pdf', 'PDFs'], ['audio', 'Audio'], ['video', 'Video'], ['text', 'Text'], ['archive', 'Archives'], ['other', 'Other']];
export const EXPIRY = [['', 'Never expires'], ['1', '1 day'], ['7', '7 days'], ['30', '30 days']];
export const fmtSize = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
export const fmtDate = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const TYPE_LABEL = { model: '3D', cad: '3D', dxf: 'Drawing', svg: 'Drawing', image: 'Photo', pdf: 'PDF', markdown: 'Markdown', html: 'HTML', audio: 'Audio', video: 'Video', text: 'Text', archive: 'Archive', office: 'Document', binary: 'Program', none: 'File' };

/** Items matching the type chip and the search (title, note, tags, project, file name). */
export function filterItems(items, { q = '', cat = 'all' } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((it) => {
    if (cat !== 'all' && it.head.category !== cat) return false;
    if (!words.length) return true;
    const hay = `${it.title} ${it.head.note} ${it.head.tags.join(' ')} ${it.head.tags.map((t) => `#${t}`).join(' ')} ${it.project} ${it.head.filename}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
/** [[project, items]] with projects ordered by their newest item. */
export function groupByProject(items) {
  const m = new Map();
  for (const it of [...items].sort((a, b) => b.updated_at - a.updated_at)) {
    if (!m.has(it.project)) m.set(it.project, []);
    m.get(it.project).push(it);
  }
  return [...m.entries()];
}
export function chipsHtml(items, cat) {
  const n = (c) => (c === 'all' ? items.length : items.filter((it) => it.head.category === c).length);
  return CATS.filter(([c]) => c === 'all' || n(c) > 0 || c === cat)
    .map(([c, label]) => `<button type="button" class="libchip${c === cat ? ' on' : ''}" data-cat="${c}">${esc(label)} <i>${n(c)}</i></button>`).join('');
}
/** Type chips earn their place only when there is something to tell apart. */
export const chipsUseful = (items) => items.length >= 6 && new Set(items.map((it) => it.head.category)).size >= 2;

/** "today", "yesterday", "3 days ago", "2 weeks ago", "on 4 Mar", "on 4 Mar 2025". */
export function ago(ms, now = Date.now()) {
  const d = new Date(ms); const n = new Date(now);
  const day = (x) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / 86_400_000;
  const days = day(n) - day(d);
  if (now - ms < 3_600_000 && days === 0) return 'just now';
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 35) return plural(Math.floor(days / 7), 'week') + ' ago';
  return `on ${d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === n.getFullYear() ? {} : { year: 'numeric' }) })}`;
}

const ICON_PATHS = {
  cad: '<path d="M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4z"/><path d="M4 7.4 12 12l8-4.6M12 12v9.2"/>',
  drawing: '<path d="M4 20h16"/><path d="m6 16 9.5-9.5a2.1 2.1 0 0 1 3 3L9 19H6z"/><path d="m14 8 3 3"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5"/>',
  pdf: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M8.5 13h7M8.5 16.5h5"/>',
  audio: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  video: '<rect x="3" y="5.5" width="13" height="13" rx="2.5"/><path d="m16 10.5 5-3v9l-5-3z"/>',
  text: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M8.5 12.5h7M8.5 15.5h7M8.5 18.5h4"/>',
  archive: '<rect x="3.5" y="4" width="17" height="4.5" rx="1.2"/><path d="M5 8.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19V8.5M10 12.5h4"/>',
  other: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
};
export const typeIcon = (cat) => `<svg class="libico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[cat] || ICON_PATHS.other}</svg>`;

/** Where a revision's thumbnail lives (null = this type never has one). */
export const thumbUrl = (itemId, rev) => (rev && (rev.thumb === 'ok' || rev.thumb === 'pending') ? `/api/v1/library/${itemId}/thumb?rev=${rev.id}` : null);

/**
 * One preview tile. The type's icon is drawn underneath and the thumbnail fades
 * in over it once loaded; a thumbnail that fails to load is removed (by the
 * page's capturing error listener), leaving the icon: never a broken image.
 */
export function thumbHtml(rev, src, { big = false } = {}) {
  const ext = String(rev?.ext || '').replace(/^\./, '').toUpperCase();
  return `<span class="libth v-${esc(rev?.view || 'none')} t-${esc(rev?.category || 'other')}${big ? ' big' : ''}">
    <i class="libph">${typeIcon(rev?.category)}${ext ? `<em>${esc(ext.slice(0, 5))}</em>` : ''}</i>${src ? `<img class="libtimg" src="${esc(src)}" alt="" loading="lazy" decoding="async">` : ''}</span>`;
}

/** Projects with saved media, newest activity first: { name, items (newest first), updated }. */
export function projectsOf(items) {
  return groupByProject(items).map(([name, list]) => ({ name, items: list, updated: list[0].updated_at }));
}
export const projectHref = (name) => `#library/p/${encodeURIComponent(name)}`;

/** A cover from the project's newest items that have a picture: one large, or one large and two small. */
function coverHtml(p) {
  const pics = p.items.filter((it) => thumbUrl(it.id, it.head));
  const pick = (pics.length ? pics : p.items).slice(0, 3);
  const tile = (it) => thumbHtml(it.head, thumbUrl(it.id, it.head));
  if (pick.length >= 3) return `<span class="libcover c3">${tile(pick[0])}<span>${tile(pick[1])}${tile(pick[2])}</span></span>`;
  if (pick.length === 2) return `<span class="libcover c2">${tile(pick[0])}${tile(pick[1])}</span>`;
  return `<span class="libcover">${tile(pick[0])}</span>`;
}
export function projectCardHtml(p, now = Date.now()) {
  return `<a class="libcard libproj" href="${esc(projectHref(p.name))}">${coverHtml(p)}
    <span class="libcap"><b>${esc(p.name)}</b><s>${plural(p.items.length, 'item')}</s><s>Updated ${esc(ago(p.updated, now))}</s></span></a>`;
}
export function itemCardHtml(it, now = Date.now(), { project = false } = {}) {
  const label = TYPE_LABEL[it.head.view] || (it.head.category === 'cad' ? '3D' : 'File');
  return `<a class="libcard libitemcard" href="#library/${esc(it.id)}" data-itemid="${esc(it.id)}"><span class="libchk" aria-hidden="true"></span>${thumbHtml(it.head, thumbUrl(it.id, it.head))}
    <span class="libbadge t-${esc(it.head.category)}">${esc(label)}</span>
    <span class="libcap"><b>${esc(it.title)}</b><s>${project ? `${esc(it.project)} · ` : ''}${esc(ago(it.updated_at, now))}${it.revisions > 1 ? ` · ${plural(it.revisions, 'version')}` : ''}</s></span></a>`;
}
export function emptyHtml() {
  return `<div class="libempty">${typeIcon('folder')}<b>Nothing saved yet</b>
    <p>When a drawing, model, photo or PDF is saved to the Library, its project shows up here.</p></div>`;
}
export function projectGridHtml(items, now = Date.now()) {
  if (!items.length) return emptyHtml();
  return `<div class="libgrid projects">${projectsOf(items).map((p) => projectCardHtml(p, now)).join('')}</div>`;
}
export function itemGridHtml(list, now = Date.now(), opts = {}) {
  if (!list.length) return `<div class="libempty small">${typeIcon('search')}<b>Nothing matches</b><p>Try another word, or clear the search.</p></div>`;
  return `<div class="libgrid">${[...list].sort((a, b) => b.updated_at - a.updated_at).map((it) => itemCardHtml(it, now, opts)).join('')}</div>`;
}
/** Grey cards with a soft shimmer while the list loads. */
export const skeletonHtml = (n = 4, captions = true) => `<div class="libgrid projects">${Array.from({ length: n }, () =>
  `<span class="libcard libskel"><span class="libcover"><span class="libth"></span></span>${captions ? '<span class="libcap"><b></b><s></s></span>' : ''}</span>`).join('')}</div>`;

/** Fade thumbnails in when they arrive; drop the ones that fail (the type icon below shows instead). Once per root. */
export function wireThumbs(root) {
  if (root.dataset.thwired) return;
  root.dataset.thwired = '1';
  root.addEventListener('load', (e) => { if (e.target.classList?.contains('libtimg') || e.target.classList?.contains('libposter')) e.target.classList.add('in'); }, true);
  root.addEventListener('error', (e) => { if (e.target.classList?.contains('libtimg') || e.target.classList?.contains('libposter')) e.target.remove(); }, true);
}
export function shareState(s, now = Date.now()) {
  if (s.revoked_at) return 'revoked';
  if (s.expires_at && s.expires_at <= now) return 'expired';
  return 'live';
}

// ------------------------------------------------------------- viewers ---

/** Render the right viewer for one revision into `host`. Returns { destroy }. */
export function mountViewer(host, o) {
  // o: { view, ext, filename, size, derived, file, viewUrl, download, thumb? }
  const fail = (msg) => { host.innerHTML = `<p class="liberr">${esc(msg)}</p><p class="libnote"><a class="libbtn" href="${esc(o.download)}" download>Download ${esc(o.filename)}</a></p>`; };
  if ((o.view === 'cad' || o.view === 'dxf') && o.derived?.status !== 'ok') {
    fail(o.derived?.status === 'failed' ? `The preview could not be made: ${o.derived.error || 'conversion failed'}.` : 'The preview is not ready yet.');
    return { destroy() {} };
  }
  if (o.view === 'image') {
    host.innerHTML = `<a href="${esc(o.file)}" target="_blank" rel="noopener"><img class="libimg" src="${esc(o.file)}" alt="" data-photo="1" data-full="${esc(o.file)}"></a>`;
    wirePhotos(host);
    host.querySelector('img').addEventListener('error', () => fail('This image could not be shown in the browser.'));
    return { destroy() {} };
  }
  // On a phone the first page, large, opens the PDF full screen (an inline frame there shows one page and cannot scroll); wider, the frame.
  if (o.view === 'pdf' && o.thumb && !window.matchMedia?.('(min-width: 900px)').matches) {
    host.innerHTML = `<a class="libpdfpage" href="${esc(o.file)}" target="_blank" rel="noopener"><img class="libposter" src="${esc(o.thumb)}" alt=""></a>
      <p class="libnote libpdfopen"><a href="${esc(o.file)}" target="_blank" rel="noopener">Open full screen</a></p>`;
    // No page picture after all: the inline frame instead.
    host.querySelector('img').addEventListener('error', () => mountViewer(host, { ...o, thumb: null }));
    return { destroy() {} };
  }
  if (o.view === 'pdf') {
    host.innerHTML = `<iframe class="libpdf" src="${esc(o.file)}" title="${esc(o.filename)}"></iframe>
      <p class="libnote libpdfopen"><a href="${esc(o.file)}" target="_blank" rel="noopener">Open full screen</a></p>`;
    return { destroy() {} };
  }
  if (o.view === 'markdown') return textDoc(host, o, fail, 'markdown');
  if (o.view === 'html') return textDoc(host, o, fail, 'html');
  if (o.view === 'svg' || o.view === 'dxf') return panZoom(host, o.view === 'dxf' ? o.viewUrl : o.file, fail);
  if (o.view === 'model' || o.view === 'cad') return model(host, o, fail);
  const u = { esc, fmtSize, copyText, typeIcon };
  if (o.view === 'audio' || o.view === 'video') return mediaViewer(host, o, o.view, fail, u);
  if (o.view === 'text') return textViewer(host, o, fail, u);
  if (o.view === 'archive') return archiveViewer(host, o, fail, u);
  const extName = String(o.ext || '').replace(/^\./, '').toUpperCase();
  const why = o.view === 'binary' ? `${extName || 'This'} is a program or binary build. It cannot be previewed or run here. Download it to use it.`
    : o.view === 'office' ? `${extName || 'This'} documents are not previewed here yet. They open in Word, Excel, PowerPoint or Pages: Download it to read it.`
    : o.view === 'none' && o.category === 'archive' ? `${extName || 'This'} archives cannot be listed here (only ZIP, TAR and TAR.GZ). Download it to open it.`
    : `${extName || 'This'} files open in their own app. Download it to look inside.`;
  host.innerHTML = `<div class="libnoview">${typeIcon(o.category)}<p>${esc(why)}</p></div>`;
  return { destroy() {} };
}

// ---------------------------------------------------- Markdown and HTML ---

/** Over this many bytes a document is not rendered/fetched without asking (the file stays downloadable). */
export const DOC_LIMITS = { markdown: 2 * 1048576, html: 8 * 1048576, source: 1048576 };

/** Markdown text -> safe HTML. `marked` and `purify` are injected so tests and the page share one code path. Every
 *  link opens in a new tab, no-referrer; only http(s)/mailto/# links and http(s)/data-image pictures survive;
 *  no <style>, <form>, <script>, inline style, or event handler (DOMPurify drops the last two by default). */
export function markdownToHtml(text, marked, purify) {
  const raw = marked.parse(String(text), { gfm: true, async: false });
  purify.addHook?.('afterSanitizeAttributes', (n) => {
    if (n.tagName === 'A') {
      const h = n.getAttribute('href') || '';
      if (h && !h.startsWith('#')) { n.setAttribute('target', '_blank'); n.setAttribute('rel', 'noopener noreferrer'); }
    } else if (n.tagName === 'IMG') {
      const src = n.getAttribute('src') || '';
      if (!/^(https?:|data:image\/(png|jpe?g|gif|webp|avif))/i.test(src)) { n.replaceWith(n.ownerDocument.createTextNode(`[image: ${n.getAttribute('alt') || src.slice(0, 60)}]`)); return; }
      n.setAttribute('referrerpolicy', 'no-referrer'); n.setAttribute('loading', 'lazy');
    } else if (n.tagName === 'INPUT') {
      if (n.getAttribute('type') !== 'checkbox') n.remove(); else n.setAttribute('disabled', '');
    }
  });
  try {
    return purify.sanitize(raw, { FORBID_TAGS: ['style', 'form', 'textarea', 'select', 'button', 'iframe', 'object', 'embed', 'link', 'meta', 'base'], FORBID_ATTR: ['style', 'srcset', 'formaction'], ADD_ATTR: ['target'] });
  } finally { purify.removeHook?.('afterSanitizeAttributes'); }
}

/** Copy text; true on success. Falls back to a hidden textarea where the async clipboard is refused (web views). */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* try the old way */ }
  try {
    const t = document.createElement('textarea'); t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(t); t.select(); const ok = document.execCommand('copy'); t.remove(); return !!ok;
  } catch { return false; }
}

/**
 * Markdown and HTML documents: a bar (Rendered | Source, Copy / Open full screen) over the body.
 * Markdown is fetched, parsed by marked and sanitised by DOMPurify. HTML is never put in this page: it is the
 * `htmlUrl` in a sandboxed iframe (scripts allowed, unique origin, CSP without network), fetched as text only for Source.
 */
function textDoc(host, o, fail, kind) {
  let alive = true; let text = null; let mode = 'rendered'; let loading = null; let forced = false;
  const limit = DOC_LIMITS[kind];
  host.innerHTML = `<div class="libdoc libdoc-${kind}"><div class="libdocbar"><span class="libseg" role="tablist">
      <button type="button" class="on" data-mode="rendered">Rendered</button><button type="button" data-mode="source">Source</button></span>
      <span class="libdocacts"><button type="button" data-copy ${kind === 'html' ? 'hidden' : ''}>Copy</button>
      ${kind === 'html' && o.htmlUrl ? `<a href="${esc(o.htmlUrl)}" target="_blank" rel="noopener" data-full>Open full screen</a>` : ''}</span></div>
    <p class="libdocmsg" data-msg hidden></p><div class="libdocbody" data-body></div></div>`;
  const body = host.querySelector('[data-body]'); const msg = host.querySelector('[data-msg]');
  const note = (t, err = false) => { msg.hidden = !t; msg.textContent = t || ''; msg.classList.toggle('err', err); };
  const isBig = () => o.size > limit && !forced;
  const download = `<a href="${esc(o.download)}" download>Download</a>`;
  const getText = () => (loading ||= (o.size > 16 * 1048576 ? Promise.reject(new Error(`it is ${fmtSize(o.size)}, too large to show here; Download it`)) : fetch(o.file, { credentials: 'same-origin' }).then(async (r) => {
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    text = await r.text(); return text;
  })));
  async function show() {
    note('');
    host.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    if (kind === 'html' && mode === 'rendered') {
      if (isBig()) { body.innerHTML = `<p class="libnote">This page is ${esc(fmtSize(o.size))}, large for a phone. <button type="button" data-force>Show it anyway</button> or ${download}.</p>`; return; }
      body.innerHTML = '<p class="libnote">Loading…</p>';
      try {
        const head = await fetch(o.htmlUrl, { method: 'HEAD', credentials: 'same-origin' });
        if (!head.ok) throw new Error(`the server answered ${head.status}`);
      } catch (e) { if (alive) { body.innerHTML = ''; note(`The page could not be shown: ${e.message}.`, true); } return; }
      if (!alive || mode !== 'rendered') return;
      body.innerHTML = `<iframe class="libhtml" title="${esc(o.filename)}" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" src="${esc(o.htmlUrl)}"></iframe>
        <p class="libnote">Runs isolated: it cannot reach Casa or the network.</p>`;
      return;
    }
    // Rendered Markdown, or the raw text of either.
    if (kind === 'markdown' && mode === 'rendered' && isBig()) { body.innerHTML = `<p class="libnote">This file is ${esc(fmtSize(o.size))}, large for a phone. <button type="button" data-force>Render it anyway</button>, <button type="button" data-showsrc>see the source</button> or ${download}.</p>`; return; }
    body.innerHTML = '<p class="libnote">Loading…</p>';
    try { await getText(); } catch (e) { if (alive) { loading = null; body.innerHTML = ''; note(`Could not load the file: ${e.message}.`, true); } return; }
    if (!alive) return;
    if (mode === 'source') {
      const cut = text.length > DOC_LIMITS.source;
      body.innerHTML = `<pre class="libsrc"></pre>${cut ? `<p class="libnote">Showing the first ${esc(fmtSize(DOC_LIMITS.source))} of ${esc(fmtSize(o.size))}. ${download} for the rest.</p>` : ''}`;
      body.querySelector('pre').textContent = cut ? text.slice(0, DOC_LIMITS.source) : text;
      return;
    }
    try {
      const [{ marked }, purify] = await Promise.all([import('./vendor/marked.esm.js?v=103'), import('./vendor/purify.es.mjs?v=103').then((m) => m.default)]);
      if (!alive || mode !== 'rendered') return;
      body.innerHTML = `<article class="libmd">${markdownToHtml(text, marked, purify)}</article>`;
      if (!body.querySelector('.libmd').textContent.trim() && !body.querySelector('.libmd img')) body.querySelector('.libmd').innerHTML = '<p class="libnote">This file is empty.</p>';
    } catch (e) { body.innerHTML = ''; note(`The document could not be rendered: ${e?.message || e}. Source still works.`, true); }
  }
  host.addEventListener('click', async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.mode) { mode = t.dataset.mode; show(); }
    else if (t.hasAttribute('data-force')) { forced = true; show(); }
    else if (t.hasAttribute('data-showsrc')) { mode = 'source'; show(); }
    else if (t.hasAttribute('data-copy')) {
      try { await getText(); } catch (err) { note(`Could not load the file to copy: ${err.message}.`, true); return; }
      const ok = await copyText(text); note(ok ? 'Copied.' : 'Copy was refused by this browser; use Source and select the text.', !ok);
      if (ok) setTimeout(() => { if (alive && msg.textContent === 'Copied.') note(''); }, 1800);
    }
  });
  show();
  return { destroy() { alive = false; } };
}

/** Calls `fn` on a quick second tap/click (<= 300 ms, within 30 px) of a single pointer; also on native dblclick.
    A drag, a second finger or a long press is not a tap. Returns the tap handler's state for tests. */
export function attachDoubleTap(el, fn, { window: win = 300, slop = 30, now = () => Date.now() } = {}) {
  let down = null; let lastTap = null; let multi = false; let fired = 0;
  const fire = () => { fired = now(); fn(); };
  el.addEventListener('pointerdown', (e) => {
    if (e.isPrimary === false) { multi = true; down = null; lastTap = null; return; }
    multi = false; down = { x: e.clientX, y: e.clientY, t: now() };
  });
  el.addEventListener('pointerup', (e) => {
    if (multi || !down || e.isPrimary === false) { if (e.isPrimary !== false) multi = false; down = null; return; }
    const d = down; down = null;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10 || now() - d.t > 400) { lastTap = null; return; }
    if (lastTap && now() - lastTap.t <= win && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= slop) { lastTap = null; fire(); return; }
    lastTap = { x: e.clientX, y: e.clientY, t: now() };
  });
  el.addEventListener('pointercancel', () => { down = null; lastTap = null; });
  el.addEventListener('dblclick', () => { if (now() - fired > 500) fire(); });
}

/** A drawing you can drag and pinch. One finger pans, two zoom, double tap resets. */
function panZoom(host, src, fail) {
  host.innerHTML = `<div class="libpz"><img src="${esc(src)}" alt="" draggable="false"><span class="libhint">Pinch to zoom · double-tap to reset</span></div>`;
  const box = host.querySelector('.libpz'); const img = box.querySelector('img');
  img.addEventListener('error', () => fail('The drawing could not be shown.'));
  let s = 1, x = 0, y = 0; const pts = new Map(); let last = null;
  const apply = () => { img.style.transform = `translate(${x}px,${y}px) scale(${s})`; };
  const zoomAt = (cx, cy, k) => { const ns = Math.min(40, Math.max(0.2, s * k)); k = ns / s; x = cx - (cx - x) * k; y = cy - (cy - y) * k; s = ns; apply(); };
  const local = (e) => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const state = () => { const p = [...pts.values()]; return p.length >= 2 ? { mid: [(p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2], d: Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]) } : { mid: p[0], d: 0 }; };
  box.addEventListener('pointerdown', (e) => { box.setPointerCapture(e.pointerId); pts.set(e.pointerId, local(e)); last = state(); });
  box.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, local(e)); const now = state();
    if (last && now.mid && last.mid) { x += now.mid[0] - last.mid[0]; y += now.mid[1] - last.mid[1]; apply(); }
    if (last && now.d && last.d) zoomAt(now.mid[0], now.mid[1], now.d / last.d);
    last = now;
  });
  const up = (e) => { pts.delete(e.pointerId); last = pts.size ? state() : null; };
  box.addEventListener('pointerup', up); box.addEventListener('pointercancel', up);
  box.addEventListener('wheel', (e) => { e.preventDefault(); const [cx, cy] = local(e); zoomAt(cx, cy, Math.exp(-e.deltaY / 300)); }, { passive: false });
  // Double-tap resets. iOS web views do not reliably fire dblclick, so detect it from pointer events.
  attachDoubleTap(box, () => { s = 1; x = 0; y = 0; apply(); });
  return { destroy() {} };
}

const Z_UP = new Set(['.stl', '.3mf', '.ply', '.step', '.stp', '.iges', '.igs', '.brep', '.brp']);

function model(host, o, fail) {
  let alive = true; let cleanup = () => {};
  host.innerHTML = `<div class="lib3d">${o.thumb ? `<img class="libposter" src="${esc(o.thumb)}" alt="">` : ''}<p class="libnote" data-st>Loading the 3D viewer…</p></div>`;
  const st = (t) => { const p = host.querySelector('[data-st]'); if (p) p.textContent = t; };
  (async () => {
    const T = await import('./vendor/three-viewer.js?v=103');
    if (!alive) return;
    const url = o.view === 'cad' ? o.viewUrl : o.file;
    st(o.view === 'model' && o.size ? `Loading the model (${fmtSize(o.size)})…` : 'Loading the model…');
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(r.status === 409 ? 'the model has not been converted' : `the server answered ${r.status}`);
    const buf = await r.arrayBuffer();
    if (!alive) return;
    const ext = o.view === 'cad' ? '.glb' : o.ext;
    let object;
    const std = () => new T.MeshStandardMaterial({ color: 0xb8bcc6, metalness: 0.15, roughness: 0.6, side: T.DoubleSide });
    if (ext === '.glb' || ext === '.gltf') object = (await new T.GLTFLoader().parseAsync(buf, '')).scene;
    // Face normals from the geometry itself: plenty of exporters write zeros there, which renders the part black.
    else if (ext === '.stl') { const g = new T.STLLoader().parse(buf); g.computeVertexNormals(); object = new T.Mesh(g, std()); }
    else if (ext === '.ply') { const g = new T.PLYLoader().parse(buf); g.computeVertexNormals(); object = new T.Mesh(g, std()); }
    else if (ext === '.obj') { object = new T.OBJLoader().parse(new TextDecoder().decode(buf)); object.traverse((c) => { if (c.isMesh) c.material = std(); }); }
    else if (ext === '.3mf') object = new T.ThreeMFLoader().parse(buf);
    else throw new Error(`no 3D loader for ${ext}`);
    const canvas = document.createElement('canvas');
    let renderer;
    try { renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: false }); } catch { throw new Error('this browser cannot show 3D (WebGL is unavailable)'); }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.NeutralToneMapping;
    const scene = new T.Scene(); scene.background = new T.Color(0x161b24);
    const zUp = Z_UP.has(o.ext);
    const camera = new T.PerspectiveCamera(40, 1, 0.01, 1e7);
    if (zUp) camera.up.set(0, 0, 1);
    scene.add(new T.HemisphereLight(0xffffff, 0x445066, 1.6));
    const key = new T.DirectionalLight(0xffffff, 1.8); camera.add(key); key.position.set(1, 1, 2); scene.add(camera);
    scene.add(object);
    const box = new T.Box3().setFromObject(object);
    if (box.isEmpty()) throw new Error('the model is empty');
    const sphere = box.getBoundingSphere(new T.Sphere());
    const r0 = sphere.radius || 1;
    const home = () => {
      // Far enough that the bounding sphere fits the NARROWER of the two fields of view (a phone is portrait).
      const v = (camera.fov * Math.PI) / 360; const h = Math.atan(Math.tan(v) * camera.aspect);
      const dist = (r0 / Math.sin(Math.min(v, h))) * 1.08;
      const dir = zUp ? new T.Vector3(1, -1.2, 0.8) : new T.Vector3(1, 0.8, 1.2);
      camera.position.copy(sphere.center).add(dir.normalize().multiplyScalar(dist));
      camera.near = r0 / 100; camera.far = r0 * 100; camera.updateProjectionMatrix();
      controls.target.copy(sphere.center); controls.update();
    };
    const wrap = host.querySelector('.lib3d');
    wrap.innerHTML = '';
    wrap.append(canvas);
    const bar = document.createElement('div'); bar.className = 'lib3dbar';
    bar.innerHTML = `<button type="button" data-home>Reset view</button><span>${esc(`${Math.round((box.max.x - box.min.x) * 10) / 10} × ${Math.round((box.max.y - box.min.y) * 10) / 10} × ${Math.round((box.max.z - box.min.z) * 10) / 10}`)}</span>`;
    wrap.append(bar);
    const controls = new T.OrbitControls(camera, canvas);
    controls.enableDamping = false; controls.screenSpacePanning = true;
    const render = () => renderer.render(scene, camera);
    controls.addEventListener('change', render);
    const size = () => { const w = wrap.clientWidth || 320; const h = wrap.clientHeight || 320; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); render(); };
    const ro = new ResizeObserver(size); ro.observe(wrap);
    bar.querySelector('[data-home]').addEventListener('click', () => { home(); render(); });
    attachDoubleTap(canvas, () => { home(); render(); });
    size(); home(); render();
    cleanup = () => { ro.disconnect(); controls.dispose(); renderer.dispose(); renderer.forceContextLoss?.(); };
  })().catch((e) => { if (alive) fail(`The 3D view could not be shown: ${e?.message || e}.`); });
  return { destroy() { alive = false; cleanup(); } };
}

/** CasaHub's web view has no download UI, so a download there is two taps:
    fetch the file (this), then hand it to the share sheet ("Save to Files")
    from a second tap — the share sheet needs a fresh user gesture. */
export async function fetchAsFile(url, filename) {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (!r.ok) throw new Error(`the server answered ${r.status}`);
  const file = new File([await r.blob()], filename, { type: 'application/octet-stream' });
  if (!navigator.canShare?.({ files: [file] })) throw new Error('this app cannot hand files to the share sheet; share the link and open it in Safari');
  return file;
}
export const inCasaHub = () => !!window.webkit?.messageHandlers;
