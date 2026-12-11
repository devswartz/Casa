/*
 * Library → Upload (docs/library.md "Uploading from the web"): the pure parts.
 *
 * Devon's files go in through the SAME door agents' saves use,
 * POST /api/v1/library?filename=&project=&title=&note=&tags=&saved_by= with the raw
 * file as the body, so the storage caps, revisions on the same title, type
 * detection and viewers are exactly the ones agents get. An XMLHttpRequest
 * (not fetch) because only it reports upload progress; the browser streams the
 * File, it is never read into memory here.
 * FAILS VISIBLY: every refusal is the server's own reason, per file, with Retry.
 */
import { esc, fmtSize } from './library-viewer.js?v=71';

export const DEFAULT_PROJECT = 'Uploads';
export const SAVED_BY = 'Devon · web upload';

/** "plan.final.pdf" -> "plan.final"; a name with no extension is kept. */
export const titleOf = (name) => String(name || '').replace(/^.*[\\/]/, '').replace(/(.)\.[^.]+$/, '$1');

/** A pasted picture is called "image.png" by every browser; give each one a name of its own. */
export function pastedName(file, now = new Date()) {
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(file.name || '')?.[1]) || ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[file.type]) || 'bin';
  const p = (n) => String(n).padStart(2, '0');
  return `Pasted ${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}-${p(now.getMinutes())}-${p(now.getSeconds())}.${ext}`;
}

/** The refusal to show before sending anything: empty, or over the one-file cap. null = fine. */
export function tooBig(file, limits) {
  if (!file.size) return 'This file is empty.';
  const cap = limits?.file_limit_bytes;
  if (cap > 0 && file.size > cap) return `This file is ${fmtSize(file.size)}; the Library accepts files up to ${fmtSize(cap)}.`;
  return null;
}

/** The query for one file. `tags` is a comma/space separated string. */
export function uploadQuery(name, m) {
  const q = new URLSearchParams({ filename: name, project: (m.project || '').trim() || DEFAULT_PROJECT, saved_by: SAVED_BY });
  if ((m.title || '').trim()) q.set('title', m.title.trim());
  if ((m.note || '').trim()) q.set('note', m.note.trim());
  const tags = String(m.tags || '').split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
  if (tags.length) q.set('tags', tags.join(','));
  return q.toString();
}

/** What the server's answer means to Devon. A same-title save is a new version, and says so. */
export function resultText(out) {
  if (out.created) return `Saved to “${out.item.project}”`;
  return `Already in “${out.item.project}”: saved as version ${out.rev.n} of “${out.item.title}”`;
}

/** Upload one file; resolves with the server's answer, rejects with an Error whose message is the reason. */
export function uploadFile(file, name, meta, { onProgress, makeXhr = () => new XMLHttpRequest() } = {}) {
  return new Promise((resolve, reject) => {
    const x = makeXhr();
    x.open('POST', `/api/v1/library?${uploadQuery(name, meta)}`);
    x.withCredentials = true;
    x.setRequestHeader('X-Casa', '1');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    if (x.upload) x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded, e.total); };
    x.onerror = () => reject(new Error('No connection to casa. Check the network and retry.'));
    x.ontimeout = () => reject(new Error('The upload timed out. Retry.'));
    x.onabort = () => reject(new Error('Cancelled.'));
    x.onload = () => {
      let j = {};
      try { j = JSON.parse(x.responseText || '{}'); } catch { /* an edge error page is not JSON */ }
      if (x.status >= 200 && x.status < 300 && j.item && j.rev) { resolve(j); return; }
      if (x.status === 401) reject(new Error('You are signed out. Reload the page and sign in again.'));
      else if (x.status === 404 && !j.reason) reject(new Error('The Library is not available to you.'));
      else if (x.status === 413 && !j.reason) reject(new Error('The server refused the file as too large (limit at the network edge). Try a smaller file.'));
      else reject(new Error(j.reason || j.message || `The server answered ${x.status}.`));
    };
    x.send(file);
  });
}

const STATE_TEXT = { queued: 'Ready', sending: 'Uploading…', done: '', error: '' };

/** The upload panel from state: { open, project, note, tags, files:[{id,name,size,title,state,pct,msg,link}] }. */
export function panelHtml(up, { projects = [], busy = false } = {}) {
  if (!up.open) return '';
  const rows = up.files.map((f) => `<li class="libup-row ${esc(f.state)}" data-upfile="${f.id}">
      <div class="libup-name"><b>${esc(f.name)}</b><s>${esc(fmtSize(f.size))}</s>
        ${f.state === 'queued' || f.state === 'error' ? `<button type="button" class="libup-x" data-upremove="${f.id}" aria-label="Remove ${esc(f.name)}">×</button>` : ''}</div>
      ${f.state === 'queued' || f.state === 'error' ? `<input class="libup-in" data-uptitle="${f.id}" value="${esc(f.title)}" placeholder="Title" aria-label="Title for ${esc(f.name)}" maxlength="200" autocomplete="off">` : ''}
      <div class="libbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${f.pct}" ${f.state === 'sending' || f.state === 'done' ? '' : 'hidden'}><i style="width:${f.pct}%"></i></div>
      <p class="libup-msg" data-upmsg="${f.id}" ${f.state === 'error' ? 'role="alert"' : ''}>${esc(f.msg || STATE_TEXT[f.state] || '')}${f.state === 'error' && !f.fatal ? ` <button type="button" class="libbtn" data-upretry="${f.id}">Retry</button>` : ''}${f.state === 'done' && f.link ? ` <a href="${esc(f.link)}">Open</a>` : ''}</p>
    </li>`).join('');
  const queued = up.files.filter((f) => f.state === 'queued' || f.state === 'error' && !f.fatal).length;
  return `<section class="libup" data-uppanel aria-label="Upload to the Library">
    <div class="libup-head"><b>Upload</b><button type="button" class="libup-x" data-upclose aria-label="Close upload">×</button></div>
    <div class="libup-drop" data-updrop>Drop files here, paste, or <button type="button" class="libbtn" data-uppick>Choose files</button></div>
    <div class="libup-fields">
      <label>Project <input data-upproject list="libup-projects" value="${esc(up.project)}" placeholder="${DEFAULT_PROJECT}" maxlength="80" autocomplete="off" autocapitalize="words"></label>
      <datalist id="libup-projects">${projects.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
      <label>Note <input data-upnote value="${esc(up.note)}" placeholder="Why you are keeping it (optional)" maxlength="2000" autocomplete="off"></label>
      <label>Tags <input data-uptags value="${esc(up.tags)}" placeholder="optional, separated by commas" maxlength="200" autocomplete="off" autocapitalize="none"></label>
    </div>
    ${rows ? `<ul class="libup-list">${rows}</ul>` : ''}
    <div class="libacts"><button type="button" class="libbtn primary" data-upgo ${busy || !queued ? 'disabled' : ''}>${busy ? 'Uploading…' : queued > 1 ? `Upload ${queued} files` : 'Upload'}</button></div>
    <p class="libnote">Saving a file with the same title in the same project adds a new version; nothing is overwritten.</p>
  </section>`;
}
