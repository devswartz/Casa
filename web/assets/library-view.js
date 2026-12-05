/*
 * Lab → Library (docs/library.md): what Devon saved out of his projects.
 *
 *   #library          grouped by project, type chips, search over title/note/tags
 *   #library/<id>     one item: viewer, note, revisions, Download, Share
 *
 * Data: /api/v1/library (src/library-routes.ts). Viewers: library-viewer.js.
 * FAILS VISIBLY: an unreadable list or item says why and offers Retry.
 */
import { EXPIRY, chipsHtml, esc, fetchAsFile, fmtDate, fmtSize, inCasaHub, libraryListHtml, mountViewer, shareState } from './library-viewer.js?v=59';

export function parseLibraryRoute(route) {
  const m = /^library(?:\/([0-9a-f]{16}))?(?:\/([0-9a-f]{16}))?$/.exec(String(route || '').replace(/^#/, ''));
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
  return `<div class="dbar"><button class="back" data-back type="button">‹ Library</button><b>${esc(it.title)}</b></div>
    <div class="libitem">
      <p class="dmeta">${esc(it.project)} · ${esc(fmtDate(rev.saved_at))} · ${esc(rev.filename)} · ${fmtSize(rev.size)}${rev.saved_by ? ` · saved by ${esc(rev.saved_by)}` : ''}</p>
      ${rev.id !== head.id ? `<p class="libold">You are looking at revision ${rev.n} of ${head.n}. <a href="#library/${esc(it.id)}">Show the latest</a></p>` : ''}
      ${rev.note ? `<p class="libnotes">${esc(rev.note)}</p>` : ''}
      ${rev.tags.length ? `<p class="libtags">${rev.tags.map((t) => `<em>#${esc(t)}</em>`).join(' ')}</p>` : ''}
      <div class="libview" data-viewer></div>
      <div class="libacts">
        <a class="libbtn" data-dl href="/api/v1/library/${esc(it.id)}/file?rev=${esc(rev.id)}&dl=1" download="${esc(rev.filename)}">Download</a>
        <button class="libbtn" type="button" data-sharebox>Share</button>
        ${rev.derived?.status === 'failed' ? '<button class="libbtn" type="button" data-reconvert>Retry preview</button>' : ''}
      </div>
      <div class="libshare-box" data-sharepanel hidden>
        <p>Anyone with the link can view and download <b>this revision</b>. No sign-in.</p>
        <div class="librow2"><select data-exp>${EXPIRY.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select>
          <button class="libbtn" type="button" data-mklink>Create link</button></div>
        <div data-newlink></div>
      </div>
      ${live.length ? `<h3>Links</h3><div class="dlist">${live.map((s) => {
        const st = shareState(s, now);
        return `<div class="drow libsharerow"><b>${st === 'live' ? 'Open link' : st === 'revoked' ? 'Revoked' : 'Expired'} · rev ${it.revs.find((r) => r.id === s.rev_id)?.n ?? '?'}</b>
          <s>made ${esc(fmtDate(s.created_at))} · ${s.expires_at ? `${st === 'expired' ? 'expired' : 'expires'} ${esc(fmtDate(s.expires_at))}` : 'never expires'} · ${s.views} ${s.views === 1 ? 'view' : 'views'}</s>
          ${st === 'live' ? `<span class="librow2"><button type="button" class="libbtn" data-sendlink="${esc(s.url || `${origin}/s/${s.token}`)}">Share…</button><button type="button" class="libbtn" data-revoke="${esc(s.token)}">Revoke</button></span>` : ''}</div>`;
      }).join('')}</div>` : ''}
      <h3>Revisions <i>${it.revs.length}</i></h3>
      <div class="dlist">${it.revs.map((r) => `<a class="drow${r.id === rev.id ? ' on' : ''}" href="#library/${esc(it.id)}${r.id === head.id ? '' : `/${esc(r.id)}`}">
        <b>Revision ${r.n}${r.id === head.id ? ' · latest' : ''}</b>
        <s>${esc(fmtDate(r.saved_at))} · ${esc(r.filename)} · ${fmtSize(r.size)}${r.saved_by ? ` · ${esc(r.saved_by)}` : ''}</s>
        ${r.note ? `<span>${esc(r.note.length > 140 ? `${r.note.slice(0, 140)}…` : r.note)}</span>` : ''}</a>`).join('')}</div>
      <p class="libdanger"><button type="button" data-delrev>Delete this revision</button> · <button type="button" data-delitem>Delete the whole item</button></p>
    </div>`;
}

export function createLibrary({ host, api, apiJson, go }) {
  const S = { q: '', cat: 'all', data: null, err: null, item: null, viewer: null, token: 0, file: null };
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

  async function showList() {
    const tok = ++S.token; S.item = null; stopViewer();
    const paint = () => {
      const l = el().querySelector('[data-llist]'); const c = el().querySelector('[data-chips]');
      if (!l) return;
      if (S.err) { l.innerHTML = `<p class="derr">${esc(S.err)} <button type="button" data-retry>Retry</button></p>`; return; }
      if (!S.data) { l.innerHTML = '<p class="empty">loading…</p>'; return; }
      const u = el().querySelector('[data-usage]'); if (u) u.innerHTML = usageHtml(S.data.usage);
      c.innerHTML = chipsHtml(S.data.items, S.cat);
      l.innerHTML = libraryListHtml(S.data.items, { q: S.q, cat: S.cat });
    };
    el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Lab</button><b>Library</b></div>
      <div class="dsearch"><input type="search" data-q placeholder="Search titles, notes, #tags" value="${esc(S.q)}" autocapitalize="none" autocomplete="off"></div>
      <div data-usage></div><div class="libchips" data-chips></div><div data-llist></div>`;
    paint();
    try { S.data = await apiJson('/api/v1/library'); S.err = null; } catch (e) { S.err = /404/.test(e.message) ? 'The Library is not available to you.' : `Could not load the Library: ${e.message}`; }
    if (tok === S.token) paint();
  }

  async function showItem({ id, rev }, keep = false) {
    const tok = ++S.token; stopViewer(); S.file = null;
    if (!keep || S.item?.id !== id) {
      el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Library</button><b>…</b></div><p class="empty">loading…</p>`;
      try { S.item = await apiJson(`/api/v1/library/${id}`); } catch (e) {
        if (tok !== S.token) return;
        el().innerHTML = `<div class="dbar"><button class="back" data-back type="button">‹ Library</button><b>Library</b></div>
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
    S.viewer = mountViewer(el().querySelector('[data-viewer]'), { view: r.view, ext: r.ext, filename: r.filename, size: r.size, derived: r.derived,
      file: `${base}/file?rev=${r.id}`, viewUrl: `${base}/view?rev=${r.id}`, download: `${base}/file?rev=${r.id}&dl=1` });
  }

  const reload = () => route(location.hash.slice(1), true);
  function wire() {
    const root = el();
    if (root.dataset.lwired) return;
    root.dataset.lwired = '1';
    root.addEventListener('click', async (ev) => {
      const t = ev.target;
      if (t.closest('[data-back]')) { ev.preventDefault(); go(S.item ? 'library' : 'lab'); return; }
      if (t.closest('[data-retry]')) { S.err = null; S.item = null; reload(); return; }
      const chip = t.closest('[data-cat]');
      if (chip) { S.cat = chip.dataset.cat; root.querySelector('[data-chips]').innerHTML = chipsHtml(S.data.items, S.cat); root.querySelector('[data-llist]').innerHTML = libraryListHtml(S.data.items, { q: S.q, cat: S.cat }); return; }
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
      const delRev = t.closest('[data-delrev]'); const delItem = t.closest('[data-delitem]');
      if (delRev || delItem) {
        const what = delItem || S.item.revs.length === 1 ? `“${S.item.title}” and all ${S.item.revs.length} revision(s)` : `revision ${S.rev.n} of “${S.item.title}”`;
        if (!confirm(`Delete ${what}? Open links to it stop working.`)) return;
        const r = await api(`/api/v1/library/${S.item.id}${delRev ? `?rev=${S.rev.id}` : ''}`, { method: 'DELETE' }).catch(() => ({ ok: false, status: 'network' }));
        if (!r.ok) { toast(`Could not delete: ${r.status}`); return; }
        const j = await r.json(); const id = S.item.id; S.data = null; S.item = null;
        toast(j.deleted === 'revision' ? 'Revision deleted' : 'Deleted');
        if (j.deleted === 'revision' && location.hash === `#library/${id}`) reload(); else go(j.deleted === 'revision' ? `library/${id}` : 'library');
      }
    });
    root.addEventListener('input', (ev) => {
      if (ev.target.matches('[data-q]') && S.data) { S.q = ev.target.value; root.querySelector('[data-llist]').innerHTML = libraryListHtml(S.data.items, { q: S.q, cat: S.cat }); }
    });
  }

  function route(r, force = false) {
    wire();
    const p = parseLibraryRoute(r);
    if (!p || !p.id) return showList();
    return showItem(p, !force);
  }
  return { show: route, hide() { stopViewer(); S.token++; }, state: S };
}
