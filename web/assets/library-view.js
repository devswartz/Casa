/*
 * More → Library (docs/library.md): what Devon saved out of his projects.
 *
 *   #library               a grid of projects, each with a cover from its newest pictures
 *   #library/p/<project>   that project's items as a grid of thumbnails, newest first
 *   #library/<id>[/<rev>]  one item: a large preview, title, note, Download, Share, versions
 *
 * Upload (docs/library.md): the Upload button, files dropped on the page, or pasted, queue in a panel
 * (project, title, note, tags), then go through the same save door agents use (library-upload.js).
 *
 * Search sits behind the magnifier in the top bar: on the landing page it
 * looks across every project, on a project page inside that project.
 * Data: /api/v1/library (src/library-routes.ts). Viewers: library-viewer.js.
 * FAILS VISIBLY: an unreadable list or item says why and offers Retry.
 */
import {
  EXPIRY, ago, chipsHtml, chipsUseful, esc, fetchAsFile, filterItems, fmtDate, fmtSize, inCasaHub, itemGridHtml, mountViewer,
  projectGridHtml, projectHref, projectsOf, shareState, skeletonHtml, thumbHtml, typeIcon, wireThumbs, TYPE_LABEL,
} from './library-viewer.js?v=129';
import { DEFAULT_PROJECT, bannerOf, pastedName, panelHtml, pickerHtml, resultText, titleOf, tooBig, uploadFile } from './library-upload.js?v=129';

/** { id, rev } for an item, { project } for a project page, all null for the landing page; null if not a Library route. */
export function parseLibraryRoute(route) {
  const r = String(route || '').replace(/^#/, '');
  const p = /^library\/p\/([^/]+)$/.exec(r);
  if (p) { try { return { id: null, rev: null, project: decodeURIComponent(p[1]) }; } catch { return null; } }
  const m = /^library(?:\/([0-9a-f]{16}))?(?:\/([0-9a-f]{16}))?$/.exec(r);
  return m ? { id: m[1] || null, rev: m[2] || null } : null;
}

/** "1.2 GB of 4 GB used", a bar, and a plain warning from 80% (or when the disk itself is short). */
export function usageHtml(u) {
  if (!u || !(u.limit_bytes > 0)) return '';
  const sz = (n) => fmtSize(n).replace('.0 ', ' ');
  const pct = Math.min(100, Math.round((u.used_bytes / u.limit_bytes) * 100));
  const level = u.used_bytes >= u.limit_bytes ? 'full' : pct >= 80 ? 'warn' : 'ok';
  const diskLow = u.free_bytes < u.min_free_bytes;
  const msg = diskLow ? 'The disk is almost full, so new saves are paused. Free some space on the server.'
    : level === 'full' ? 'The Library is full. New saves are refused until you delete something.'
    : level === 'warn' ? 'The Library is almost full. Delete what you no longer need.' : '';
  return `<div class="libuse ${diskLow ? 'full' : level}"><p><b>${esc(sz(u.used_bytes))}</b> of ${esc(sz(u.limit_bytes))} used</p>
    <div class="libbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>${msg ? `<p class="libwarn">${esc(msg)}</p>` : ''}</div>`;
}

export function itemHtml(it, rev, { now = Date.now(), origin = '' } = {}) {
  const head = it.revs[0];
  const live = it.shares;
  const one = it.revs.length === 1;
  const ext = String(rev.ext || '').replace(/^\./, '').toUpperCase();
  const label = TYPE_LABEL[rev.view] || 'File';
  return `<div class="dbar libtop"><button class="back" data-back type="button">‹ ${esc(it.project)}</button><b></b></div>
    <div class="libitem">
      <div class="libview v-${esc(rev.view)}" data-viewer></div>
      <div class="libhead">
        <span class="libbadge t-${esc(rev.category || 'other')}">${esc(label)}</span>
        <h1>${esc(it.title)}</h1>
        <p class="libmeta">${esc(it.project)} · Saved ${esc(ago(rev.saved_at, now))}${ext ? ` · ${esc(ext)}` : ''} · ${fmtSize(rev.size)}</p>
      </div>
      ${rev.id !== head.id ? `<p class="libold">You are looking at version ${rev.n} of ${head.n}. <a href="#library/${esc(it.id)}">Show the latest</a></p>` : ''}
      ${rev.note ? `<p class="libnotes">${esc(rev.note)}</p>` : ''}
      ${rev.tags.length ? `<p class="libtags">${rev.tags.map((t) => `<em>#${esc(t)}</em>`).join(' ')}</p>` : ''}
      <div class="libacts">
        <a class="libbtn primary" data-dl href="/api/v1/library/${esc(it.id)}/file?rev=${esc(rev.id)}&dl=1" download="${esc(rev.filename)}">Download</a>
        <button class="libbtn" type="button" data-sharebox>Share</button>
        ${rev.derived?.status === 'failed' ? '<button class="libbtn" type="button" data-reconvert>Retry preview</button>' : ''}
      </div>
      <div class="libshare-box" data-sharepanel hidden>
        <p>Anyone with the link can view and download <b>this version</b>. No sign-in.</p>
        <div class="librow2"><select data-exp>${EXPIRY.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select>
          <button class="libbtn primary" type="button" data-mklink>Create link</button></div>
        <div data-newlink></div>
      </div>
      ${live.length ? `<h3>Links</h3><div class="dlist">${live.map((s) => {
        const st = shareState(s, now);
        return `<div class="drow libsharerow"><b>${st === 'live' ? 'Open link' : st === 'revoked' ? 'Revoked' : 'Expired'}${one ? '' : ` · version ${it.revs.find((r) => r.id === s.rev_id)?.n ?? '?'}`}</b>
          <s>made ${esc(fmtDate(s.created_at))} · ${s.expires_at ? `${st === 'expired' ? 'expired' : 'expires'} ${esc(fmtDate(s.expires_at))}` : 'never expires'} · ${s.views} ${s.views === 1 ? 'view' : 'views'}</s>
          ${st === 'live' ? `<span class="librow2"><button type="button" class="libbtn" data-sendlink="${esc(s.url || `${origin}/s/${s.token}`)}">Share…</button><button type="button" class="libbtn" data-revoke="${esc(s.token)}">Revoke</button></span>` : ''}</div>`;
      }).join('')}</div>` : ''}
      ${one ? '' : `<h3>Versions <i>${it.revs.length}</i></h3>
      <div class="dlist">${it.revs.map((r) => `<a class="drow${r.id === rev.id ? ' on' : ''}" href="#library/${esc(it.id)}${r.id === head.id ? '' : `/${esc(r.id)}`}">
        <b>Version ${r.n}${r.id === head.id ? ' · latest' : ''}</b>
        <s>${esc(fmtDate(r.saved_at))} · ${esc(r.filename)} · ${fmtSize(r.size)}</s>
        ${r.note ? `<span>${esc(r.note.length > 140 ? `${r.note.slice(0, 140)}…` : r.note)}</span>` : ''}</a>`).join('')}</div>`}
      <p class="libfile">${esc(rev.filename)}${rev.saved_by ? ` · saved by ${esc(rev.saved_by)}` : ''}</p>
      <p class="libdanger">${one ? '<button type="button" data-delitem>Delete</button>' : '<button type="button" data-delrev>Delete this version</button> · <button type="button" data-delitem>Delete all versions</button>'}</p>
    </div>`;
}

/** The "Shared links" list on the landing page: one row per bundle link (several files, one link). */
export function bundlesHtml(list, { now = Date.now() } = {}) {
  if (!list?.length) return '';
  return `<h3>Shared links <i>${list.length}</i></h3><div class="dlist" data-bundlelist>${list.map((b) => {
    const st = shareState(b, now);
    const names = b.files.slice(0, 3).map((f) => f.title).join(', ') + (b.files.length > 3 ? ` +${b.files.length - 3} more` : '');
    return `<div class="drow libsharerow"><b>${b.files.length} ${b.files.length === 1 ? 'file' : 'files'} · ${st === 'live' ? 'Open link' : st === 'revoked' ? 'Revoked' : 'Expired'}</b>
      <s>${esc(names)}</s>
      <s>made ${esc(fmtDate(b.created_at))} · ${b.expires_at ? `${st === 'expired' ? 'expired' : 'expires'} ${esc(fmtDate(b.expires_at))}` : 'never expires'} · ${b.views} ${b.views === 1 ? 'view' : 'views'}</s>
      ${st === 'live' ? `<span class="librow2"><button type="button" class="libbtn" data-sendlink="${esc(b.url)}">Share…</button><button type="button" class="libbtn" data-copylink="${esc(b.url)}">Copy</button><button type="button" class="libbtn" data-revoke="${esc(b.token)}">Revoke</button></span>` : ''}</div>`;
  }).join('')}</div>`;
}

/** The bar shown while files are selected: count, select all / none, Share link, Done. */
export function selBarHtml(n, total) {
  return `<span class="libselcount" aria-live="polite">${n ? `${n} selected` : 'Select files'}</span>
    <button type="button" class="libbtn" data-selall>${n && n >= total ? 'Select none' : 'Select all'}</button>
    <button type="button" class="libbtn primary" data-selshare${n ? '' : ' disabled'}>Share link</button>
    <button type="button" class="libbtn" data-seldone>Done</button>`;
}

/** The share dialog's body: expiry, then (after Create) the link with Copy and the share sheet. */
export function bundleDialogHtml({ n, days = '7', url = '', error = '', busy = false, canShare = false }) {
  const files = `${n} ${n === 1 ? 'file' : 'files'}`;
  if (url) return `<p>One link for <b>${files}</b>. Anyone with it can open and download them. No sign-in.</p><p class="liblink">${esc(url)}</p>
    <span class="librow2">${canShare ? `<button type="button" class="libbtn primary" data-sendlink="${esc(url)}">Share…</button>` : ''}<button type="button" class="libbtn${canShare ? '' : ' primary'}" data-copylink="${esc(url)}">Copy</button><button type="button" class="libbtn" data-dlgclose>Done</button></span>`;
  return `<p>One link for <b>${files}</b>: anyone with it can open and download them (and the whole set as a zip). No sign-in.</p>
    <div class="librow2"><select data-bexp>${EXPIRY.filter(([v]) => v).map(([v, l]) => `<option value="${v}"${v === String(days) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <button type="button" class="libbtn primary" data-bmk${busy ? ' disabled' : ''}>${busy ? 'Making…' : 'Create link'}</button>
      <button type="button" class="libbtn" data-dlgclose>Cancel</button></div>${error ? `<p class="liberr" role="alert">${esc(error)}</p>` : ''}`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The confirmation panel for deleting a project: what goes, and a field for its name. */
export function projDelHtml(d) {
  if (!d.summary) return `<div class="libdelpanel"><p class="libnote">${d.err ? `<span class="liberr">${esc(d.err)}</span>` : 'Checking what is in it…'}</p>${d.err ? '<button type="button" class="libbtn" data-projno>Back</button>' : ''}</div>`;
  const sm = d.summary;
  return `<div class="libdelpanel" role="alert"><b>Delete the project “${esc(d.name)}”?</b>
    <p>This removes ${plural(sm.items, 'item')}${sm.revisions !== sm.items ? ` (${plural(sm.revisions, 'version')})` : ''}, all their files (${esc(fmtSize(sm.bytes))}) and every open link to them. It cannot be undone.</p>
    <label>Type <code>${esc(d.name)}</code> to confirm<input type="text" data-projname autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(d.typed || '')}"></label>
    ${d.err ? `<p class="liberr">${esc(d.err)}</p>` : ''}
    <span class="libdelacts"><button type="button" class="libbtn danger" data-projgo ${d.typed === d.name && !d.busy ? '' : 'disabled'}>${d.busy ? 'Deleting…' : 'Delete project'}</button> <button type="button" class="libbtn" data-projno ${d.busy ? 'disabled' : ''}>Cancel</button></span></div>`;
}
export function createLibrary({ host, api, apiJson, go }) {
  const S = { sel: { on: false, ids: new Set(), lp: null, lpFired: false, dlg: null }, bundles: null, bundlesErr: null,
    q: '', cat: 'all', data: null, err: null, item: null, viewer: null, token: 0, file: null, project: undefined, search: false, active: false, paint: null,
    up: { open: false, project: '', note: '', tags: '', files: [], busy: false, seq: 0, banner: null } };
  const el = () => host();
  const toast = (t) => {
    let b = el().querySelector('.dtoast');
    if (!b) { b = document.createElement('div'); b.className = 'dtoast'; el().append(b); }
    b.textContent = t; b.classList.add('on');
    clearTimeout(S.toastT); S.toastT = setTimeout(() => b.classList.remove('on'), 2200);
  };
  const stopViewer = () => { S.viewer?.destroy(); S.viewer = null; };
  const send = async (url, title) => {
    if (navigator.share) { try { await navigator.share({ url, title }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { toast(url); }
  };


  // ---------------------------------------------------------------- upload ---
  const up = S.up;
  const projectNames = () => (S.data ? projectsOf(S.data.items).map((p) => p.name) : []);
  const slot = () => el().querySelector('[data-upslot]');
  function renderUp() { const s = slot(); if (s) s.innerHTML = panelHtml(up, { projects: projectNames(), busy: up.busy }); }
  const fileRow = (id) => up.files.find((f) => f.id === id);
  /** Chosen, dropped or pasted files: shown at once and sent at once (choosing IS the intent; a second
   *  "Upload" tap was easy to miss). Each row keeps its status until the panel is closed. */
  function addFiles(list, pasted = false) {
    const files = [...list].filter((f) => f && typeof f.size === 'number');
    if (!files.length) return;
    up.banner = null;
    if (!up.open || !up.files.length) up.project = projectNamed(S.project)?.name ?? (S.project || DEFAULT_PROJECT);
    up.open = true;
    for (const file of files) {
      const name = pasted && /^image\.\w+$/i.test(file.name || '') ? pastedName(file) : (file.name || pastedName(file));
      const f = { id: ++up.seq, file, name, size: file.size, title: titleOf(name), state: 'queued', pct: 0, msg: '', link: '', fatal: false, project: '' };
      const why = tooBig(file, S.data?.usage);
      if (why) Object.assign(f, { state: 'error', msg: why, fatal: true });
      up.files.push(f);
    }
    if (S.item || !slot()) go(S.item ? projectHref(S.item.project).slice(1) : 'library');  // the panel lives on the list pages
    else { renderUp(); slot()?.scrollIntoView?.({ block: 'nearest' }); }
    void runUploads();
  }
  async function runUploads() {
    if (up.busy) return;
    up.busy = true; renderUp();
    let any = false;
    for (const f of up.files) {
      if (f.state !== 'queued') continue;
      f.state = 'sending'; f.pct = 0; f.msg = 'Uploading…'; renderUp();
      try {
        const out = await uploadFile(f.file, f.name, { project: up.project, title: f.title, note: up.note, tags: up.tags }, {
          onProgress: (a, b) => {
            f.pct = Math.min(100, Math.round((a / b) * 100)); f.msg = `Uploading… ${f.pct}%`;
            const row = el().querySelector(`[data-upfile="${f.id}"]`);
            if (row) { const bar = row.querySelector('.libbar'); bar?.querySelector('i')?.style.setProperty('width', `${f.pct}%`); bar?.setAttribute('aria-valuenow', f.pct); row.querySelector('[data-upmsg]').firstChild.textContent = f.msg; }
          },
        });
        f.state = 'done'; f.pct = 100; f.msg = resultText(out); f.link = `#library/${out.item.id}`; f.project = out.item.project; any = true;
      } catch (e) { f.state = 'error'; f.msg = String(e.message || e); f.fatal = false; }
      renderUp();
    }
    up.busy = false; up.banner = bannerOf(up.files); renderUp();
    if (any) {
      try { S.data = await apiJson('/api/v1/library'); S.err = null; S.paint?.(); renderUp(); } catch (e) {
        up.banner = { ...(up.banner || {}), ok: false, text: `${up.banner?.text || 'Saved.'} The list could not refresh (${e.message || e}); reload the page.` }; renderUp();
      }
    }
  }
  function onUpClick(t) {
    if (t.closest('[data-upclose]')) { if (up.busy) { toast('Wait for the upload to finish.'); return true; } up.open = false; up.files = []; up.banner = null; renderUp(); return true; }
    if (t.closest('[data-upgo]')) { void runUploads(); return true; }
    const rm = t.closest('[data-upremove]');
    if (rm) { up.files = up.files.filter((f) => f.id !== Number(rm.dataset.upremove)); renderUp(); return true; }
    const rt = t.closest('[data-upretry]');
    if (rt) { const f = fileRow(Number(rt.dataset.upretry)); if (f) { f.state = 'queued'; f.msg = ''; f.pct = 0; renderUp(); void runUploads(); } return true; }
    return false;
  }
  function onUpInput(t) {
    if (t.matches('[data-upproject]')) up.project = t.value;
    else if (t.matches('[data-upnote]')) up.note = t.value;
    else if (t.matches('[data-uptags]')) up.tags = t.value;
    else if (t.matches('[data-uptitle]')) { const f = fileRow(Number(t.dataset.uptitle)); if (f) f.title = t.value; }
    else return false;
    return true;
  }
  const hasFiles = (ev) => [...(ev.dataTransfer?.types || [])].includes('Files');

  /** The project a page shows, matched without regard to case (routes arrive lower-cased). */
  /** "Delete project": only on a project's own page. Asks in the page (no browser confirm: CasaHub suppresses it), and the
   *  button stays off until the project's name has been typed exactly. */
  function paintProjDel(p) {
    const slot = el().querySelector('[data-projdel]'); if (!slot) return;
    const d = S.projdel;
    if (!d || d.name !== p.name) { slot.innerHTML = `<p class="libdelproj"><button type="button" data-delproj>Delete project…</button></p>`; return; }
    if (slot.querySelector('[data-projname]') && !d.err && !d.busy) return;   // keep what is being typed
    slot.innerHTML = projDelHtml(d);
  }
  const projectNamed = (name) => (S.data ? projectsOf(S.data.items).find((p) => p.name.toLowerCase() === String(name).toLowerCase()) : null);

  // ---------------------------------------------------------------- select ---
  // Select mode (button, or press-and-hold a card, or the checkbox that shows in the corner): tapping a card toggles it
  // instead of opening it; the bar offers "Share link" for the lot (ONE link, docs/library.md "Bundle links").
  const sel = S.sel;
  /** The items a list page is showing now (what "Select all" means). */
  const visibleItems = () => {
    if (!S.data) return [];
    if (S.project === null) return S.q.trim() ? filterItems(S.data.items, { q: S.q }) : [];
    const p = projectNamed(S.project);
    return p ? filterItems(p.items, { q: S.q, cat: chipsUseful(p.items) ? S.cat : 'all' }) : [];
  };
  function paintSel() {
    const root = el(); if (!root) return;
    const l = root.querySelector('[data-llist]'); if (!l) return;
    const canSelect = S.project !== null || !!S.q.trim();
    const btn = root.querySelector('[data-selbtn]');
    if (btn) { btn.hidden = !canSelect; btn.classList.toggle('on', sel.on); }
    if (!canSelect && sel.on) { sel.on = false; sel.ids.clear(); }
    l.classList.toggle('libselecting', sel.on);
    for (const c of l.querySelectorAll('.libitemcard[data-itemid]')) { const on = sel.ids.has(c.dataset.itemid); c.classList.toggle('sel', on); c.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    const bar = root.querySelector('[data-selbar]');
    if (bar) { bar.hidden = !sel.on; if (sel.on) bar.innerHTML = selBarHtml(sel.ids.size, visibleItems().length); }
  }
  function clearSel() { sel.on = false; sel.ids.clear(); sel.dlg = null; sel.lpFired = false; clearTimeout(sel.lp); }
  function toggleSel(id) { if (sel.ids.has(id)) sel.ids.delete(id); else sel.ids.add(id); paintSel(); }
  function renderDlg() {
    const d = el().querySelector('[data-sharedlg]'); if (!d) return;
    d.hidden = !sel.dlg;
    if (sel.dlg) d.querySelector('[data-dlgbody]').innerHTML = bundleDialogHtml({ n: sel.ids.size, canShare: !!navigator.share, ...sel.dlg });
  }
  async function makeBundle() {
    const d = sel.dlg; if (!d || d.busy) return;
    const days = el().querySelector('[data-bexp]')?.value || '7';
    const items = (S.data?.items || []).filter((it) => sel.ids.has(it.id)).map((it) => ({ id: it.id, rev: it.head.id }));
    Object.assign(d, { days, busy: true, error: '' }); renderDlg();
    try {
      const r = await api('/api/v1/library/bundle', { method: 'POST', body: JSON.stringify({ items, days: Number(days) }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.reason || `the server answered ${r.status}`);
      Object.assign(d, { busy: false, url: j.url, n: j.files.length });
      if (j.zip_problem) d.error = `Note: “Download all” will not work: ${j.zip_problem}`;
      if (S.project === null) void loadBundles();
    } catch (e) { Object.assign(d, { busy: false, error: `Could not make a link: ${e.message || e}` }); }
    renderDlg();
  }
  async function loadBundles() {
    try { S.bundles = (await apiJson('/api/v1/library/bundles')).bundles; S.bundlesErr = null; } catch (e) { S.bundlesErr = `Could not load the shared links: ${e.message || e}`; }
    const b = el().querySelector('[data-bundles]');
    if (b) b.innerHTML = S.q.trim() ? '' : S.bundlesErr ? `<p class="derr">${esc(S.bundlesErr)}</p>` : bundlesHtml(S.bundles);
  }
  /** Press-and-hold a card to start selecting (touch and mouse); the click that ends the hold must not open the item. */
  function wireSelect(root) {
    const slop = 10; let at = null;
    root.addEventListener('pointerdown', (ev) => {
      const card = ev.target.closest?.('.libitemcard[data-itemid]');
      if (!card || (ev.pointerType === 'mouse' && ev.button !== 0) || sel.on) return;
      at = { x: ev.clientX, y: ev.clientY }; clearTimeout(sel.lp);
      sel.lp = setTimeout(() => { sel.lpFired = true; sel.on = true; sel.ids.add(card.dataset.itemid); paintSel(); navigator.vibrate?.(15); }, 450);
    });
    const cancel = () => { clearTimeout(sel.lp); at = null; if (sel.lpFired) setTimeout(() => { sel.lpFired = false; }, 500); };
    root.addEventListener('pointermove', (ev) => { if (at && Math.hypot(ev.clientX - at.x, ev.clientY - at.y) > slop) cancel(); });
    root.addEventListener('pointerup', cancel); root.addEventListener('pointercancel', cancel);
    root.addEventListener('scroll', cancel, true);
    root.addEventListener('contextmenu', (ev) => { if (ev.target.closest?.('.libitemcard') && (sel.on || sel.lpFired)) ev.preventDefault(); });
    root.addEventListener('click', (ev) => {
      if (sel.lpFired) { sel.lpFired = false; ev.preventDefault(); ev.stopPropagation(); return; }
      const card = ev.target.closest?.('.libitemcard[data-itemid]');
      if (card && sel.on) { ev.preventDefault(); ev.stopPropagation(); toggleSel(card.dataset.itemid); }
    }, true);
  }
  /** Clicks on the select button, bar and dialog. True when it was one of ours. */
  function onSelClick(t) {
    if (t.closest('[data-selbtn]')) { sel.on = !sel.on; if (!sel.on) sel.ids.clear(); paintSel(); return true; }
    if (t.closest('[data-seldone]')) { sel.on = false; sel.ids.clear(); paintSel(); return true; }
    if (t.closest('[data-selall]')) {
      const vis = visibleItems();
      if (sel.ids.size >= vis.length && vis.every((it) => sel.ids.has(it.id))) sel.ids.clear(); else for (const it of vis) sel.ids.add(it.id);
      paintSel(); return true;
    }
    if (t.closest('[data-selshare]')) { if (sel.ids.size) { sel.dlg = { days: '7', url: '', error: '', busy: false }; renderDlg(); } return true; }
    if (t.closest('[data-bmk]')) { void makeBundle(); return true; }
    if (t.closest('[data-dlgclose]')) {
      const done = !!sel.dlg?.url; sel.dlg = null; renderDlg();
      if (done) { sel.on = false; sel.ids.clear(); paintSel(); }
      return true;
    }
    return false;
  }

  /** The landing page (project === null) or one project's grid. Shows what it already has at once, then refreshes. */
  async function showList(project = null) {
    const tok = ++S.token; S.item = null; stopViewer();
    if (S.project !== project) { S.cat = 'all'; S.q = ''; S.search = false; S.projdel = null; clearSel(); }
    S.project = project;
    const paint = () => {
      const root = el(); const l = root.querySelector('[data-llist]');
      if (!l) return;
      const t = root.querySelector('[data-title]'); const sub = root.querySelector('[data-sub]'); const c = root.querySelector('[data-chips]');
      if (S.err) { l.innerHTML = `<p class="derr">${esc(S.err)} <button type="button" data-retry>Retry</button></p>`; paintSel(); return; }
      if (!S.data) { l.innerHTML = skeletonHtml(project ? 6 : 4); return; }
      const now = Date.now();
      const u = root.querySelector('[data-usage]'); if (u) u.innerHTML = project || !S.data.items.length ? '' : usageHtml(S.data.usage);
      if (project === null) {
        const ps = projectsOf(S.data.items);
        if (t) t.textContent = 'Library';
        if (sub) sub.textContent = S.data.items.length ? `${ps.length} ${ps.length === 1 ? 'project' : 'projects'} · ${S.data.items.length} ${S.data.items.length === 1 ? 'item' : 'items'}` : '';
        c.innerHTML = '';
        l.innerHTML = S.q.trim() ? itemGridHtml(filterItems(S.data.items, { q: S.q }), now, { project: true }) : projectGridHtml(S.data.items, now);
        paintSel();
        return;
      }
      const p = projectNamed(project);
      if (!p) { l.innerHTML = '<div class="libempty">' + typeIcon('folder') + '<b>Nothing here any more</b><p>This project has no saved items. <a href="#library">Back to the Library</a></p></div>'; c.innerHTML = ''; return; }
      if (t) t.textContent = p.name;
      if (sub) sub.textContent = `${p.items.length} ${p.items.length === 1 ? 'item' : 'items'} · Updated ${ago(p.updated, now)}`;
      paintProjDel(p);
      c.innerHTML = chipsUseful(p.items) ? chipsHtml(p.items, S.cat) : '';
      l.innerHTML = itemGridHtml(filterItems(p.items, { q: S.q, cat: chipsUseful(p.items) ? S.cat : 'all' }), now);
      paintSel();
    };
    const name = project === null ? 'Library' : (projectNamed(project)?.name ?? '');
    el().innerHTML = `<div class="dbar libtop"><button class="back" data-back type="button">‹ ${project === null ? 'More' : 'Library'}</button><b></b>
        ${pickerHtml('Upload', 'libupbtn')}
        <button type="button" class="libselbtn${sel.on ? ' on' : ''}" data-selbtn hidden>Select</button>
        <button type="button" class="libsearchbtn${S.search ? ' on' : ''}" data-searchbtn aria-label="Search">${typeIcon('search')}</button></div>
      <div class="dsearch libsearch" data-searchrow ${S.search ? '' : 'hidden'}><input type="search" data-q placeholder="${project === null ? 'Search everything' : 'Search this project'}" value="${esc(S.q)}" autocapitalize="none" autocomplete="off"></div>
      <header class="libintro"><h1 data-title>${esc(name)}</h1><p data-sub></p></header>
      <div data-upslot></div><div class="libchips" data-chips></div><div class="libbody" data-llist></div><div data-bundles></div><div data-usage></div><div data-projdel></div>
      <div class="libselbar" data-selbar hidden></div>
      <div class="libdlg" data-sharedlg hidden><div class="libdlgbox" role="dialog" aria-modal="true" aria-label="Share link"><h3>Share link</h3><div data-dlgbody></div></div></div>`;
    S.paint = paint; renderUp();
    paint();
    try { S.data = await apiJson('/api/v1/library'); S.err = null; } catch (e) { S.err = /404/.test(e.message) ? 'The Library is not available to you.' : `Could not load the Library: ${e.message}`; }
    if (tok === S.token) paint();
    if (tok === S.token && project === null) await loadBundles();
    if (tok === S.token) renderDlg();
  }

  async function showItem({ id, rev }, keep = false) {
    const tok = ++S.token; stopViewer(); S.file = null; S.paint = null; clearSel();
    if (!keep || S.item?.id !== id) {
      el().innerHTML = `<div class="dbar libtop"><button class="back" data-back type="button">‹ Library</button><b></b></div>
        <div class="libitem"><div class="libview libskel"></div><div class="libhead libskel"><b></b><s></s></div></div>`;
      try { S.item = await apiJson(`/api/v1/library/${id}`); } catch (e) {
        if (tok !== S.token) return;
        el().innerHTML = `<div class="dbar libtop"><button class="back" data-back type="button">‹ Library</button><b></b></div>
          <p class="derr">${/404/.test(e.message) ? 'That item is not in the Library (deleted, or not yours to see).' : `Could not load it: ${esc(e.message)}`} <button type="button" data-retry>Retry</button></p>`;
        return;
      }
      if (tok !== S.token) return;
    }
    const it = S.item;
    const r = (rev && it.revs.find((x) => x.id === rev)) || it.revs[0];
    S.rev = r;
    el().innerHTML = itemHtml(it, r, { origin: location.origin });
    const base = `/api/v1/library/${it.id}`;
    S.viewer = mountViewer(el().querySelector('[data-viewer]'), { view: r.view, ext: r.ext, category: r.category, filename: r.filename, size: r.size, derived: r.derived,
      file: `${base}/file?rev=${r.id}`, viewUrl: `${base}/view?rev=${r.id}`, htmlUrl: `${base}/html?rev=${r.id}`, listUrl: `${base}/list?rev=${r.id}`, download: `${base}/file?rev=${r.id}&dl=1`,
      thumb: r.thumb === 'ok' ? `${base}/thumb?rev=${r.id}` : null });
  }

  const reload = () => route(location.hash.slice(1), true);
  function wire() {
    const root = el();
    if (root.dataset.lwired) return;
    root.dataset.lwired = '1';
    wireThumbs(root);
    // Drag files onto the page (desktop), or paste them (a screenshot, a copied file).
    let depth = 0;
    const undrag = () => { depth = 0; root.classList.remove('libdrag'); };
    root.addEventListener('dragenter', (ev) => { if (hasFiles(ev)) { ev.preventDefault(); depth++; root.classList.add('libdrag'); } });
    root.addEventListener('dragover', (ev) => { if (hasFiles(ev)) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; } });
    root.addEventListener('dragleave', (ev) => { if (hasFiles(ev) && --depth <= 0) undrag(); });
    root.addEventListener('drop', (ev) => { if (!hasFiles(ev)) return; ev.preventDefault(); undrag(); addFiles(ev.dataTransfer.files); });
    document.addEventListener('paste', (ev) => {
      if (!S.active || !ev.clipboardData?.files?.length) return;
      ev.preventDefault(); addFiles(ev.clipboardData.files, true);
    });
    // The picker's own change event (library-upload.js pickerHtml). Copy the list first, then clear the
    // input so choosing the same file again still fires.
    root.addEventListener('change', (ev) => {
      const t = ev.target;
      if (!t.matches?.('[data-upinput]')) return;
      const files = [...(t.files || [])]; t.value = '';
      addFiles(files);
    });
    const relist = () => showList(S.project);
    wireSelect(root);
    root.addEventListener('click', async (ev) => {
      const t = ev.target;
      if (onUpClick(t) || onSelClick(t)) return;
      if (t.closest('[data-back]')) { ev.preventDefault(); go(S.item ? projectHref(S.item.project).slice(1) : S.project !== null ? 'library' : 'apps'); return; }
      if (t.closest('[data-retry]')) { S.err = null; S.item = null; reload(); return; }
      if (t.closest('[data-searchbtn]')) {
        S.search = !S.search; if (!S.search && S.q) { S.q = ''; void relist(); return; }
        root.querySelector('[data-searchrow]').hidden = !S.search; t.closest('[data-searchbtn]').classList.toggle('on', S.search);
        if (S.search) root.querySelector('[data-q]').focus();
        return;
      }
      if (t.closest('[data-delproj]') && S.project !== null) {
        const p = projectNamed(S.project); if (!p) return;
        S.projdel = { name: p.name, summary: null, typed: '', err: null, busy: false };
        S.paint?.();
        try { S.projdel.summary = await apiJson(`/api/v1/library/projects/summary?name=${encodeURIComponent(p.name)}`); } catch (e) { S.projdel.err = `Could not check the project: ${e.message || e}`; }
        S.projdel.name === p.name && S.paint?.();
        return;
      }
      if (t.closest('[data-projno]')) { S.projdel = null; S.paint?.(); return; }
      if (t.closest('[data-projgo]') && S.projdel?.summary) {
        const d = S.projdel; if (d.typed !== d.name || d.busy) return;
        d.busy = true; d.err = null; S.paint?.();
        try {
          const r = await api(`/api/v1/library/projects?name=${encodeURIComponent(d.name)}&confirm=${encodeURIComponent(d.typed)}`, { method: 'DELETE' });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.reason || j.message || `the server answered ${r.status}`);
          S.projdel = null; S.data = null;
          toast(`Deleted “${d.name}”: ${plural(j.items, 'item')}, ${fmtSize(j.freed_bytes)} freed`);
          go('library');
        } catch (e) { d.busy = false; d.err = `Not deleted: ${e.message || e}`; S.paint?.(); }
        return;
      }
      const chip = t.closest('[data-cat]');
      if (chip) { S.cat = chip.dataset.cat; void relist(); return; }
      const dl = t.closest('[data-dl]');
      if (dl && inCasaHub()) {
        ev.preventDefault();
        if (S.file) { navigator.share({ files: [S.file], title: S.file.name }).catch(() => {}); return; }
        dl.textContent = 'Preparing…';
        try { S.file = await fetchAsFile(dl.getAttribute('href'), S.rev.filename); dl.textContent = 'Save to Files…'; } catch (e) { dl.textContent = 'Download'; toast(String(e.message || e)); }
        return;
      }
      if (t.closest('[data-sharebox]')) { const p = root.querySelector('[data-sharepanel]'); p.hidden = !p.hidden; return; }
      if (t.closest('[data-mklink]')) {
        const days = root.querySelector('[data-exp]').value;
        try {
          const r = await api(`/api/v1/library/${S.item.id}/share`, { method: 'POST', body: JSON.stringify({ rev: S.rev.id, ...(days ? { days: Number(days) } : {}) }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.reason || `the server answered ${r.status}`);
          S.item.shares.unshift(j);
          // Repaint so the new link is in the Links list too, keeping the panel open with the link in it.
          S.viewer?.destroy(); showItem({ id: S.item.id, rev: S.rev.id }, true);
          const panel = el().querySelector('[data-sharepanel]'); panel.hidden = false; el().querySelector('[data-exp]').value = days;
          el().querySelector('[data-newlink]').innerHTML = `<p class="liblink">${esc(j.url)}</p><span class="librow2"><button type="button" class="libbtn" data-sendlink="${esc(j.url)}">Share…</button><button type="button" class="libbtn" data-copylink="${esc(j.url)}">Copy</button></span>`;
        } catch (e) { toast(`Could not make a link: ${e.message || e}`); }
        return;
      }
      const sl = t.closest('[data-sendlink]');
      if (sl) { void send(sl.dataset.sendlink, S.item?.title); return; }
      const cl = t.closest('[data-copylink]');
      if (cl) { try { await navigator.clipboard.writeText(cl.dataset.copylink); toast('Link copied'); } catch { toast(cl.dataset.copylink); } return; }
      const rv = t.closest('[data-revoke]');
      if (rv) {
        const r = await api(`/api/v1/library/shares/${encodeURIComponent(rv.dataset.revoke)}`, { method: 'DELETE' }).catch((e) => ({ ok: false, status: e.message }));
        if (!r.ok) { toast(`Could not revoke: ${r.status}`); return; }
        toast('Link revoked'); S.item = null; reload(); return;
      }
      if (t.closest('[data-reconvert]')) {
        toast('Converting…');
        const r = await api(`/api/v1/library/${S.item.id}/reconvert?rev=${S.rev.id}`, { method: 'POST' }).catch(() => ({ ok: false }));
        if (!r.ok) toast('Retry failed'); S.item = null; reload(); return;
      }
      // No browser confirm dialog: CasaHub's web view suppresses it (returns false), so Delete did nothing. Ask in the page.
      const delAsk = t.closest('[data-delrev], [data-delitem]');
      const danger = root.querySelector('.libdanger');
      if (delAsk && S.item && danger) {
        const rev = !!delAsk.closest('[data-delrev]') || delAsk.hasAttribute('data-delrev');
        const what = S.item.revs.length === 1 ? `“${S.item.title}”` : !rev ? `“${S.item.title}” and all ${S.item.revs.length} versions` : `version ${S.rev.n} of “${S.item.title}”`;
        danger.dataset.html = danger.innerHTML;
        danger.innerHTML = `<span class="libconfirm" role="alert">Delete ${esc(what)}? Open links to it stop working. <button type="button" class="libbtn danger" data-delgo="${rev ? 'rev' : 'item'}">Delete</button> <button type="button" class="libbtn" data-delno>Cancel</button></span>`;
        return;
      }
      if (t.closest('[data-delno]')) { if (danger?.dataset.html) danger.innerHTML = danger.dataset.html; return; }
      const go1 = t.closest('[data-delgo]');
      if (go1 && S.item) {
        const delRev = go1.dataset.delgo === 'rev';
        const fail = (why) => { if (danger) danger.innerHTML = `<span class="liberr" role="alert">Could not delete: ${esc(why)} <button type="button" class="libbtn" data-delno>Back</button></span>`; toast(`Could not delete: ${why}`); };
        go1.disabled = true; go1.textContent = 'Deleting…';
        let r;
        try { r = await api(`/api/v1/library/${S.item.id}${delRev ? `?rev=${S.rev.id}` : ''}`, { method: 'DELETE' }); } catch (e) { fail(`no connection (${e?.message || e})`); return; }
        if (!r.ok) { const j = await r.json().catch(() => ({})); fail(j.reason || j.message || `the server answered ${r.status}`); return; }
        const j = await r.json().catch(() => ({ deleted: delRev ? 'revision' : 'item' })); const id = S.item.id; const proj = S.item.project; S.data = null; S.item = null;
        toast(j.deleted === 'revision' ? 'Version deleted' : 'Deleted');
        if (j.deleted === 'revision') { if (location.hash === `#library/${id}`) reload(); else go(`library/${id}`); return; }
        // Back to the project, or to the projects grid when that was its last item (projects exist only while they hold items).
        let left = true;
        try { const d = await apiJson('/api/v1/library'); S.data = d; S.err = null; left = projectsOf(d.items).some((x) => x.name.toLowerCase() === proj.toLowerCase()); } catch { /* the list page reports its own failure */ }
        const dest = left ? projectHref(proj).slice(1) : 'library';
        if (location.hash === `#${dest}`) reload(); else go(dest);
      }
    });
    root.addEventListener('input', (ev) => {
      if (onUpInput(ev.target)) return;
      if (ev.target.matches('[data-projname]') && S.projdel) {
        S.projdel.typed = ev.target.value;
        const go2 = el().querySelector('[data-projgo]'); if (go2) go2.disabled = S.projdel.typed !== S.projdel.name;
        return;
      }
      if (!ev.target.matches('[data-q]') || !S.data) return;
      S.q = ev.target.value;
      const p = S.project === null ? null : projectNamed(S.project);
      root.querySelector('[data-llist]').innerHTML = S.project === null
        ? (S.q.trim() ? itemGridHtml(filterItems(S.data.items, { q: S.q }), Date.now(), { project: true }) : projectGridHtml(S.data.items))
        : itemGridHtml(filterItems(p ? p.items : [], { q: S.q, cat: S.cat }));
      paintSel();
      if (S.project === null) { const b = root.querySelector('[data-bundles]'); if (b) b.innerHTML = S.q.trim() || S.bundlesErr ? '' : bundlesHtml(S.bundles); }
    });
  }

  function route(r, force = false) {
    wire(); S.active = true;
    const p = parseLibraryRoute(r);
    if (!p || !p.id) return showList(p?.project ?? null);
    return showItem(p, !force);
  }
  return { show: route, hide() { stopViewer(); S.token++; S.active = false; clearSel(); }, state: S };
}
