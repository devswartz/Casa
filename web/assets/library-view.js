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
} from './library-viewer.js?v=75';
import { DEFAULT_PROJECT, bannerOf, pastedName, panelHtml, pickerHtml, resultText, titleOf, tooBig, uploadFile } from './library-upload.js?v=75';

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

export function createLibrary({ host, api, apiJson, go }) {
  const S = { q: '', cat: 'all', data: null, err: null, item: null, viewer: null, token: 0, file: null, project: undefined, search: false, active: false, paint: null,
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
  const projectNamed = (name) => (S.data ? projectsOf(S.data.items).find((p) => p.name.toLowerCase() === String(name).toLowerCase()) : null);

  /** The landing page (project === null) or one project's grid. Shows what it already has at once, then refreshes. */
  async function showList(project = null) {
    const tok = ++S.token; S.item = null; stopViewer();
    if (S.project !== project) { S.cat = 'all'; S.q = ''; S.search = false; }
    S.project = project;
    const paint = () => {
      const root = el(); const l = root.querySelector('[data-llist]');
      if (!l) return;
      const t = root.querySelector('[data-title]'); const sub = root.querySelector('[data-sub]'); const c = root.querySelector('[data-chips]');
      if (S.err) { l.innerHTML = `<p class="derr">${esc(S.err)} <button type="button" data-retry>Retry</button></p>`; return; }
      if (!S.data) { l.innerHTML = skeletonHtml(project ? 6 : 4); return; }
      const now = Date.now();
      const u = root.querySelector('[data-usage]'); if (u) u.innerHTML = project || !S.data.items.length ? '' : usageHtml(S.data.usage);
      if (project === null) {
        const ps = projectsOf(S.data.items);
        if (t) t.textContent = 'Library';
        if (sub) sub.textContent = S.data.items.length ? `${ps.length} ${ps.length === 1 ? 'project' : 'projects'} · ${S.data.items.length} ${S.data.items.length === 1 ? 'item' : 'items'}` : '';
        c.innerHTML = '';
        l.innerHTML = S.q.trim() ? itemGridHtml(filterItems(S.data.items, { q: S.q }), now, { project: true }) : projectGridHtml(S.data.items, now);
        return;
      }
      const p = projectNamed(project);
      if (!p) { l.innerHTML = '<div class="libempty">' + typeIcon('folder') + '<b>Nothing here any more</b><p>This project has no saved items. <a href="#library">Back to the Library</a></p></div>'; c.innerHTML = ''; return; }
      if (t) t.textContent = p.name;
      if (sub) sub.textContent = `${p.items.length} ${p.items.length === 1 ? 'item' : 'items'} · Updated ${ago(p.updated, now)}`;
      c.innerHTML = chipsUseful(p.items) ? chipsHtml(p.items, S.cat) : '';
      l.innerHTML = itemGridHtml(filterItems(p.items, { q: S.q, cat: chipsUseful(p.items) ? S.cat : 'all' }), now);
    };
    const name = project === null ? 'Library' : (projectNamed(project)?.name ?? '');
    el().innerHTML = `<div class="dbar libtop"><button class="back" data-back type="button">‹ ${project === null ? 'More' : 'Library'}</button><b></b>
        ${pickerHtml('Upload', 'libupbtn')}
        <button type="button" class="libsearchbtn${S.search ? ' on' : ''}" data-searchbtn aria-label="Search">${typeIcon('search')}</button></div>
      <div class="dsearch libsearch" data-searchrow ${S.search ? '' : 'hidden'}><input type="search" data-q placeholder="${project === null ? 'Search everything' : 'Search this project'}" value="${esc(S.q)}" autocapitalize="none" autocomplete="off"></div>
      <header class="libintro"><h1 data-title>${esc(name)}</h1><p data-sub></p></header>
      <div data-upslot></div><div class="libchips" data-chips></div><div class="libbody" data-llist></div><div data-usage></div>`;
    S.paint = paint; renderUp();
    paint();
    try { S.data = await apiJson('/api/v1/library'); S.err = null; } catch (e) { S.err = /404/.test(e.message) ? 'The Library is not available to you.' : `Could not load the Library: ${e.message}`; }
    if (tok === S.token) paint();
  }

  async function showItem({ id, rev }, keep = false) {
    const tok = ++S.token; stopViewer(); S.file = null; S.paint = null;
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
      file: `${base}/file?rev=${r.id}`, viewUrl: `${base}/view?rev=${r.id}`, htmlUrl: `${base}/html?rev=${r.id}`, download: `${base}/file?rev=${r.id}&dl=1`,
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
    root.addEventListener('click', async (ev) => {
      const t = ev.target;
      if (onUpClick(t)) return;
      if (t.closest('[data-back]')) { ev.preventDefault(); go(S.item ? projectHref(S.item.project).slice(1) : S.project !== null ? 'library' : 'apps'); return; }
      if (t.closest('[data-retry]')) { S.err = null; S.item = null; reload(); return; }
      if (t.closest('[data-searchbtn]')) {
        S.search = !S.search; if (!S.search && S.q) { S.q = ''; void relist(); return; }
        root.querySelector('[data-searchrow]').hidden = !S.search; t.closest('[data-searchbtn]').classList.toggle('on', S.search);
        if (S.search) root.querySelector('[data-q]').focus();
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
      if (!ev.target.matches('[data-q]') || !S.data) return;
      S.q = ev.target.value;
      const p = S.project === null ? null : projectNamed(S.project);
      root.querySelector('[data-llist]').innerHTML = S.project === null
        ? (S.q.trim() ? itemGridHtml(filterItems(S.data.items, { q: S.q }), Date.now(), { project: true }) : projectGridHtml(S.data.items))
        : itemGridHtml(filterItems(p ? p.items : [], { q: S.q, cat: S.cat }));
    });
  }

  function route(r, force = false) {
    wire(); S.active = true;
    const p = parseLibraryRoute(r);
    if (!p || !p.id) return showList(p?.project ?? null);
    return showItem(p, !force);
  }
  return { show: route, hide() { stopViewer(); S.token++; S.active = false; }, state: S };
}
