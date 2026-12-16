/*
 * Library readers for files that are not images or documents (docs/library.md "Audio, video, text, archives"):
 *   audio / video  a native <audio>/<video controls> (the file route answers Range, so seeking works on iOS Safari)
 *   text / code    a monospace viewer with Copy; the first TEXT_LIMITS.first bytes, a button for more; CSV/TSV as a table
 *   archive        the list of names and sizes (the server reads the directory; nothing is extracted)
 * Everything untrusted goes in through textContent or esc(): file text is NEVER put in as HTML.
 * `u` carries the viewer's helpers { esc, fmtSize, copyText, typeIcon } so this file imports nothing.
 */
export const TEXT_LIMITS = { first: 256 * 1024, more: 4 * 1048576, rows: 500, cols: 40 };

/** RFC-4180-ish delimited text -> rows (quotes, doubled quotes, embedded newlines). */
export function parseDelimited(text, sep = ',') {
  const rows = []; let row = []; let f = ''; let q = false; let i = 0;
  const end = () => { row.push(f); f = ''; };
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"' && f === '') q = true;
    else if (c === sep) end();
    else if (c === '\n') { end(); rows.push(row); row = []; }
    else if (c === '\r') { /* part of CRLF */ } else f += c;
  }
  if (f !== '' || row.length) { end(); rows.push(row); }
  return rows;
}
/** Which separator a CSV/TSV is, by extension, else the most common of , ; tab in the first line. */
export const separatorFor = (ext, text) => {
  if (ext === '.tsv') return '\t';
  const l = text.split('\n', 1)[0];
  return ext === '.csv' && !(l.split(';').length > l.split(',').length) ? ',' : (l.split('\t').length > l.split(',').length ? '\t' : l.split(';').length > l.split(',').length ? ';' : ',');
};

export function tableHtml(rows, esc, { maxRows = TEXT_LIMITS.rows, maxCols = TEXT_LIMITS.cols } = {}) {
  const shown = rows.slice(0, maxRows);
  const cols = Math.min(maxCols, Math.max(0, ...shown.map((r) => r.length)));
  const cell = (tag, r) => Array.from({ length: cols }, (_, i) => `<${tag}>${esc(String(r[i] ?? '').slice(0, 500))}</${tag}>`).join('');
  const [head, ...rest] = shown;
  return `<div class="libtblwrap"><table class="libtbl"><thead><tr>${head ? cell('th', head) : ''}</tr></thead><tbody>${rest.map((r) => `<tr>${cell('td', r)}</tr>`).join('')}</tbody></table></div>`
    + (rows.length > maxRows || shown.some((r) => r.length > maxCols) ? `<p class="libnote">Showing ${shown.length.toLocaleString()} of ${rows.length.toLocaleString()} rows${shown.some((r) => r.length > maxCols) ? ` and the first ${maxCols} columns` : ''}. Raw or Download has everything.</p>` : '');
}

export function mediaViewer(host, o, kind, fail, u) {
  const { esc, fmtSize } = u;
  const tag = kind === 'video' ? 'video' : 'audio';
  host.innerHTML = `<div class="libmedia libmedia-${kind}">${kind === 'audio' ? u.typeIcon('audio') : ''}
    <${tag} controls ${kind === 'video' ? 'playsinline ' : ''}preload="metadata" src="${esc(o.file)}"></${tag}>
    <p class="libnote">${esc(o.filename)} · ${esc(fmtSize(o.size))} · <a href="${esc(o.download)}" download>Download</a></p></div>`;
  const el = host.querySelector(tag);
  el.addEventListener('error', () => {
    const code = el.error?.code;
    fail(code === 4 ? `This browser cannot play ${String(o.ext || '').replace(/^\./, '').toUpperCase() || 'this'} ${kind}. Download it to play it elsewhere.` : `The ${kind} could not be loaded${el.error?.message ? `: ${el.error.message}` : ''}.`);
  });
  return { destroy() { el.pause?.(); el.removeAttribute('src'); el.load?.(); } };
}

export function textViewer(host, o, fail, u) {
  const { esc, fmtSize, copyText } = u;
  let alive = true; let limit = TEXT_LIMITS.first; let text = ''; let got = 0; let mode = /^\.(csv|tsv)$/.test(o.ext) ? 'table' : 'raw'; let busy = null;
  const delimited = /^\.(csv|tsv)$/.test(o.ext);
  host.innerHTML = `<div class="libdoc libdoc-text"><div class="libdocbar">
      ${delimited ? '<span class="libseg" role="tablist"><button type="button" data-mode="table">Table</button><button type="button" data-mode="raw">Raw</button></span>' : `<span class="libdocname">${esc(String(o.ext || '').replace(/^\./, '').toUpperCase() || 'Text')}</span>`}
      <span class="libdocacts"><button type="button" data-copy>Copy</button></span></div>
    <p class="libdocmsg" data-msg hidden></p><div class="libdocbody" data-body></div></div>`;
  const body = host.querySelector('[data-body]'); const msg = host.querySelector('[data-msg]');
  const note = (t, err = false) => { msg.hidden = !t; msg.textContent = t || ''; msg.classList.toggle('err', err); };
  const download = `<a href="${esc(o.download)}" download>Download</a>`;
  async function load() {
    if (got >= limit || got >= o.size) return;
    const r = await fetch(o.file, { credentials: 'same-origin', headers: o.size > limit ? { Range: `bytes=0-${limit - 1}` } : {} });
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    const buf = await r.arrayBuffer();
    got = buf.byteLength;
    text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    if (got < o.size && /�$/.test(text)) text = text.slice(0, -1);   // a character cut by the range
  }
  async function show() {
    host.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    note('');
    if (o.size === 0) { body.innerHTML = '<p class="libnote">This file is empty.</p>'; return; }
    if (!text) body.innerHTML = '<p class="libnote">Loading…</p>';
    try { await (busy ||= load().finally(() => { busy = null; })); } catch (e) { if (alive) { body.innerHTML = ''; note(`Could not load the file: ${e.message}.`, true); } return; }
    if (!alive) return;
    const partial = got < o.size;
    // A range ends mid-line: drop the cut line so a table row is never half a row.
    const shownText = partial && text.includes('\n') ? text.slice(0, text.lastIndexOf('\n')) : text;
    const more = partial ? `<p class="libnote">Showing the first ${esc(fmtSize(got))} of ${esc(fmtSize(o.size))}. ${limit < TEXT_LIMITS.more && o.size > limit ? `<button type="button" data-more>Show first ${esc(fmtSize(Math.min(TEXT_LIMITS.more, o.size)))}</button> or ` : ''}${download} for the whole file.</p>` : '';
    if (mode === 'table') {
      const rows = parseDelimited(shownText, separatorFor(o.ext, shownText));
      body.innerHTML = tableHtml(rows, esc) + more;
    } else {
      body.innerHTML = `<pre class="libsrc"></pre>${more}`;
      body.querySelector('pre').textContent = shownText;
    }
  }
  host.addEventListener('click', async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.mode) { mode = t.dataset.mode; show(); }
    else if (t.hasAttribute('data-more')) { limit = Math.min(TEXT_LIMITS.more, o.size); text = ''; show(); }
    else if (t.hasAttribute('data-copy')) {
      try { await (busy ||= load().finally(() => { busy = null; })); } catch (err) { note(`Could not load the file to copy: ${err.message}.`, true); return; }
      const ok = await copyText(text);
      note(ok ? (got < o.size ? `Copied the first ${fmtSize(got)}.` : 'Copied.') : 'Copy was refused by this browser; select the text instead.', !ok);
      if (ok) setTimeout(() => { if (alive && /^Copied/.test(msg.textContent)) note(''); }, 2200);
    }
  });
  show();
  return { destroy() { alive = false; } };
}

export function archiveViewer(host, o, fail, u) {
  const { esc, fmtSize } = u;
  let alive = true;
  host.innerHTML = '<p class="libnote">Reading the contents…</p>';
  if (!o.listUrl) { fail('This archive cannot be listed.'); return { destroy() {} }; }
  (async () => {
    const r = await fetch(o.listUrl, { credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.reason || `the server answered ${r.status}`);
    if (!alive) return;
    const files = j.entries.filter((e) => !e.dir).length;
    host.innerHTML = `<div class="libarch"><p class="libnote"><b>${esc(String(j.format).toUpperCase())}</b> · ${j.truncated ? 'at least ' : ''}${j.total.toLocaleString()} ${j.total === 1 ? 'entry' : 'entries'} · ${esc(fmtSize(j.total_size))} unpacked · <a href="${esc(o.download)}" download>Download</a></p>
      ${j.binary ? `<p class="libarchbin">${esc(j.binary)}</p>` : ''}
      <ul class="libarchlist">${j.entries.map((e) => `<li class="${e.dir ? 'dir' : ''}"><span>${esc(e.name)}</span><s>${e.dir ? '' : esc(fmtSize(e.size))}</s></li>`).join('')}</ul>
      ${j.entries.length < j.total || j.truncated ? `<p class="libnote">Showing the first ${j.entries.length.toLocaleString()} of ${j.truncated ? 'more than ' : ''}${j.total.toLocaleString()} entries (${files.toLocaleString()} files in view). Download for everything.</p>` : ''}</div>`;
  })().catch((e) => { if (alive) fail(`The contents could not be listed: ${e?.message || e}.`); });
  return { destroy() { alive = false; } };
}
