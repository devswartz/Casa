/*
 * mcp__casa__save_to_library: a manager or worker on ANY runner saves a file
 * from its own machine into Devon's Library (casa docs/library.md "Saving from
 * an agent"). Like show_user, the runner reads the file and sends it to casa;
 * unlike show_user (one base64 frame on the link, 25 MB), a Library file may
 * be hundreds of MB, so it goes over HTTPS to casa's agent upload routes
 * (src/library-agent.ts) in parts of at most `part_bytes`, each streamed from
 * disk (never the whole file in memory) and hashed on the way; casa checks
 * the hash at the end.
 *
 * Auth: the runner's own link credential (link.mjs authHeader), sent to the
 * same host the link dials. Nothing new to configure, no other secret.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const SAVE_DAYS = Object.freeze([1, 7, 30]);
const PREFIX = '/api/v1/library/agent/uploads';
/** One part may take this long (32 MB on a slow uplink); the finish includes a STEP conversion (casa allows 180 s). */
export const PART_TIMEOUT_MS = 10 * 60_000;
export const FINISH_TIMEOUT_MS = 6 * 60_000;

/** wss://host/api/v1/claude/runner -> https://host (the link's own host). */
export function httpBase(linkUrl) {
  const u = new URL(String(linkUrl));
  const proto = u.protocol === 'wss:' ? 'https:' : u.protocol === 'ws:' ? 'http:' : u.protocol;
  return `${proto}//${u.host}`;
}

export const SAVE_DESCRIPTION =
  'Save a file from this machine into Devon\'s Library in casa (Lab -> Library), for future reference: drawings, STEP/STL/CAD, ' +
  'images, PDFs, office documents. Saving the same project + title again (or naming the item with replaces) adds a new revision; ' +
  'nothing is overwritten. Returns the casa link (#library/<id>) and, with share_days (1, 7 or 30), an open share link that needs ' +
  'no sign-in. Only for files Devon wants kept; never secrets or credentials.';

/** The tool's zod shape (so team.mjs and the tests share one definition). */
export function saveShape(z) {
  return {
    path: z.string().describe('File to save; absolute or relative to the working directory'),
    project: z.string().optional().describe('Library project to file it under (default: this casa project\'s name)'),
    title: z.string().optional().describe('Item title (default: the file name without its extension)'),
    note: z.string().optional().describe('Why it is kept / what changed in this revision'),
    tags: z.array(z.string()).optional(),
    replaces: z.string().optional().describe('An existing item id: save this as its new revision'),
    share_days: z.number().optional().describe('Also make an open share link that expires in 1, 7 or 30 days'),
  };
}

/**
 * One JSON or streamed request. Resolves {status, body} (body parsed when it
 * is JSON); rejects only on a transport failure, with the reason.
 */
export function call(base, auth, method, path, { json, file, start, end, timeoutMs, signal, onData } = {}) {
  return new Promise((done, reject) => {
    const u = new URL(path, base);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
      method,
      headers: {
        authorization: auth,
        ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(file ? { 'content-type': 'application/octet-stream', 'content-length': String(end - start + 1) } : {}),
      },
      signal,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = text;
        try { body = JSON.parse(text); } catch { /* not JSON: kept as text */ }
        done({ status: res.statusCode ?? 0, body });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs ?? 60_000, () => req.destroy(new Error(`no answer from casa within ${Math.round((timeoutMs ?? 60_000) / 1000)} s`)));
    req.on('error', reject);
    if (json !== undefined) return req.end(JSON.stringify(json));
    if (!file) return req.end();
    const rs = createReadStream(file, { start, end });
    rs.on('data', (c) => onData?.(c));
    rs.on('error', (e) => req.destroy(e));
    rs.pipe(req);
  });
}

const reasonOf = (r) => {
  if (r.status === 404 && (!r.body || r.body.error === 'not_found' && !r.body.reason)) return 'casa does not offer agent saves (it needs updating, or this runner is unknown to it)';
  const b = r.body;
  return typeof b === 'object' && b ? `${b.reason ?? b.error ?? 'refused'} (HTTP ${r.status})` : `HTTP ${r.status}${b ? `: ${String(b).slice(0, 200)}` : ''}`;
};

/**
 * Save one file. Returns the text the agent sees; throws Error(reason) on any
 * failure (the caller turns it into an MCP error result).
 *
 * @param {object} o
 * @param {string} o.base        casa's https origin (httpBase)
 * @param {string} o.auth        the runner's bearer header
 * @param {string} o.sid         the calling session
 * @param {string} o.cwd         its working directory, for a relative path
 * @param {object} o.args        the tool's arguments
 * @param {AbortSignal} [o.signal]
 * @param {typeof call} [o.call]  injected by tests
 */
export async function saveToLibrary(o) {
  const a = o.args ?? {};
  const doCall = o.call ?? call;
  const path = String(a.path ?? '').trim();
  if (!path) throw new Error('path is required');
  const abs = isAbsolute(path) ? path : resolve(o.cwd, path);
  let st;
  try { st = await stat(abs); } catch { throw new Error(`No such file: ${abs}`); }
  if (!st.isFile()) throw new Error(`Not a file: ${abs}`);
  if (st.size === 0) throw new Error(`The file is empty: ${abs}`);
  if (a.share_days !== undefined && a.share_days !== null && !SAVE_DAYS.includes(Number(a.share_days))) throw new Error(`share_days must be 1, 7 or 30 (got ${a.share_days})`);
  const net = (what) => (e) => { throw new Error(`upload failed (${what}): ${String(e?.message ?? e).slice(0, 200)}`); };

  const begin = await doCall(o.base, o.auth, 'POST', PREFIX, {
    json: {
      sid: o.sid, filename: basename(abs), size: st.size,
      ...Object.fromEntries(['project', 'title', 'note', 'replaces'].filter((k) => typeof a[k] === 'string' && a[k].trim()).map((k) => [k, a[k]])),
      ...(Array.isArray(a.tags) && a.tags.length ? { tags: a.tags } : {}),
      ...(a.share_days ? { share_days: Number(a.share_days) } : {}),
    },
    signal: o.signal,
  }).catch(net('could not reach casa'));
  if (begin.status !== 201 || !begin.body?.upload) throw new Error(`casa refused the save: ${reasonOf(begin)}`);
  const id = begin.body.upload;
  const part = Math.max(1, Number(begin.body.part_bytes) || 32 * 1024 * 1024);

  const hash = createHash('sha256');
  const abandon = () => doCall(o.base, o.auth, 'DELETE', `${PREFIX}/${id}`, { timeoutMs: 15_000 }).catch(() => {});
  try {
    for (let off = 0; off < st.size; off += part) {
      const end = Math.min(st.size, off + part) - 1;
      const r = await doCall(o.base, o.auth, 'PUT', `${PREFIX}/${id}?offset=${off}`, {
        file: abs, start: off, end, timeoutMs: PART_TIMEOUT_MS, signal: o.signal, onData: (c) => hash.update(c),
      }).catch(net(`at byte ${off} of ${st.size}`));
      if (r.status !== 200) throw new Error(`upload failed at byte ${off} of ${st.size}: ${reasonOf(r)}`);
    }
  } catch (e) { await abandon(); throw e; }
  const fin = await doCall(o.base, o.auth, 'POST', `${PREFIX}/${id}/finish`, { json: { sha256: hash.digest('hex') }, timeoutMs: FINISH_TIMEOUT_MS, signal: o.signal })
    .catch(net('finishing; the file may or may not have been saved: check the Library before saving again'));
  if (fin.status !== 200 && fin.status !== 201) throw new Error(`casa did not save it: ${reasonOf(fin)}`);
  const b = fin.body;
  const lines = [
    `Saved to Devon's Library as revision ${b.rev} of "${b.title}" (project ${b.project}): ${b.link}`,
  ];
  if (b.preview?.status === 'failed') lines.push(`The PREVIEW FAILED (${b.preview.error ?? 'no reason'}); the file is saved and downloadable.`);
  if (b.share) lines.push(`Open share link (no sign-in, expires ${new Date(b.share.expires_at).toISOString().slice(0, 10)}): ${b.share.url}`);
  return { text: lines.join('\n'), result: b };
}

// ---------------------------------------------------------------------------
// View, download, delete, share (casa docs/library.md "Managing the Library
// from an agent"): the same bearer and the same team-session rule as saving.
// ---------------------------------------------------------------------------
const AGENT = '/api/v1/library/agent';
const fmt = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
const day = (t) => new Date(t).toISOString().slice(0, 10);
const usageLine = (u) => (u ? `Library usage: ${fmt(u.used_bytes)} of ${fmt(u.limit_bytes)} (${Math.round((u.used_bytes / u.limit_bytes) * 100)}%), ${u.files} stored file(s); disk free ${fmt(u.free_bytes)}.` : '');

export const LIST_DESCRIPTION =
  'List what is in Devon\'s Library (casa Lab -> Library): id, title, project, note, tags, type, revisions, size, saved_by, saved_at, whether shared; ' +
  'plus how full the Library is against its cap. Filter by project (exact), query (words matched against title/project/note/tags/file name) and type ' +
  '(drawing, cad, image, pdf, other, or an extension like step). Newest first.';
export const GET_DESCRIPTION =
  'One Library item by its exact id: metadata, every revision (id, number, file, size, note, saver), the casa link (#library/<id>) and its share links. ' +
  'An ACTIVE share link is shown with its full open URL (you act for Devon; anyone holding it can open the file, so do not paste it anywhere public). ' +
  'With download_to, also copies that revision\'s file (rev = number or id; default the latest) to that path on THIS machine so you can read it. ' +
  'It refuses to replace an existing file unless overwrite is true, and writes only that one file.';
export const DELETE_DESCRIPTION =
  'Delete ONE Library item (all its revisions) or, with rev, ONE revision, by exact id. Irreversible: files no other revision uses are removed and ' +
  'the item\'s share links die with it. No bulk or wildcard delete; look the item up with library_list/library_get first and delete only what Devon asked you to. ' +
  'Returns what was deleted and the space freed; casa records who deleted it.';
export const SHARE_DESCRIPTION =
  'Make an open share link (no sign-in) to an item\'s latest revision, or to rev, that expires in 1, 7 or 30 days. Anyone with the link can open that one file.';
export const REVOKE_DESCRIPTION = 'Revoke an open share link by its token (the last part of /s/<token>); it stops working at once.';

export const listShape = (z) => ({
  project: z.string().optional().describe('Only this Library project (exact name, any case)'),
  query: z.string().optional().describe('Words that must all appear in title, project, note, tags or file name'),
  type: z.string().optional().describe('drawing, cad, image, pdf or other; or a file extension such as step'),
});
export const getShape = (z) => ({
  id: z.string().describe('The exact item id (16 hex characters) from library_list'),
  rev: z.union([z.string(), z.number()]).optional().describe('Revision number or id (for download_to; default the latest)'),
  download_to: z.string().optional().describe('Copy the file to this path on this machine (absolute or relative to the working directory); the file name is part of the path'),
  overwrite: z.boolean().optional().describe('Allow replacing an existing file at download_to (default false)'),
});
export const deleteShape = (z) => ({
  id: z.string().describe('The exact item id (16 hex characters)'),
  rev: z.union([z.string(), z.number()]).optional().describe('Delete only this revision (number or id); without it the whole item goes'),
});
export const shareShape = (z) => ({
  id: z.string().describe('The exact item id'),
  days: z.number().describe('Expires in 1, 7 or 30 days'),
  rev: z.union([z.string(), z.number()]).optional().describe('Revision number or id (default the latest)'),
});
export const revokeShape = (z) => ({ token: z.string().describe('The share token: the last part of the /s/<token> link') });

/** A JSON POST to an agent action; a non-2xx is an Error carrying casa's reason. */
async function act(o, action, json, what) {
  const doCall = o.call ?? call;
  const r = await doCall(o.base, o.auth, 'POST', `${AGENT}/${action}`, { json: { sid: o.sid, ...json }, signal: o.signal, timeoutMs: 60_000 })
    .catch((e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); });
  if (r.status !== 200 && r.status !== 201) throw new Error(r.status === 404 && (!r.body || (r.body.error === 'not_found' && !r.body.reason)) ? `casa does not offer agent ${what} (it needs updating, or this runner is unknown to it)` : reasonOf(r));
  return r.body;
}

export async function libraryList(o) {
  const a = o.args ?? {};
  const b = await act(o, 'list', Object.fromEntries(['project', 'query', 'type'].filter((k) => typeof a[k] === 'string' && a[k].trim()).map((k) => [k, a[k]])), 'listing');
  const lines = b.items.map((i) => `- ${i.id}  "${i.title}"  [${i.project}]  ${i.type}  ${fmt(i.size)}  rev ${i.revisions}${i.revisions === 1 ? '' : 's'}${i.shared ? `  SHARED (${i.active_shares})` : ''}  saved ${day(i.saved_at)} by ${i.saved_by}` +
    `${i.tags?.length ? `  tags: ${i.tags.join(', ')}` : ''}${i.note ? `\n    note: ${String(i.note).slice(0, 200)}` : ''}`);
  const head = `${b.found} item(s)${b.found !== b.total_items ? ` of ${b.total_items} in the Library` : ''}${b.truncated ? `; showing the newest ${b.shown}: narrow it with project/query/type` : ''}.`;
  return { text: [head, ...lines, usageLine(b.usage)].filter(Boolean).join('\n'), result: b };
}

/** Where download_to lands: the path as given, made absolute against cwd. */
export function downloadTarget(cwd, p) {
  const t = String(p ?? '').trim();
  if (!t) throw new Error('download_to is empty');
  if (/[\\/]$/.test(t)) throw new Error(`download_to must be a file path including the file name, not a directory: ${t}`);
  return isAbsolute(t) ? resolve(t) : resolve(cwd, t);
}

/**
 * Stream the revision to `target` via a temp file beside it, check the
 * SHA-256 casa sent, then put it in place: link() when not overwriting (fails
 * if anything, even a dangling symlink, is there), rename() when overwriting
 * (replaces the name itself, never writes through a symlink).
 */
async function download(o, id, rev, target, overwrite) {
  const existing = await lstat(target).catch(() => null);
  if (existing && existing.isDirectory()) throw new Error(`${target} is a directory; give a file path`);
  if (existing && !overwrite) throw new Error(`${target} already exists; pass overwrite:true to replace it, or choose another path`);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true }).catch((e) => { throw new Error(`cannot create ${dir}: ${e.code ?? e.message}`); });
  const tmp = join(dir, `.${basename(target)}.casa-${randomBytes(4).toString('hex')}.part`);
  const u = new URL(`${AGENT}/file`, o.base);
  const hash = createHash('sha256');
  let size = 0;
  let sha;
  try {
    await new Promise((done, reject) => {
      const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'POST', headers: { authorization: o.auth, 'content-type': 'application/json' }, signal: o.signal }, (res) => {
        if (res.statusCode !== 200) {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let body = Buffer.concat(chunks).toString('utf8');
            try { body = JSON.parse(body); } catch { /* text */ }
            reject(new Error(reasonOf({ status: res.statusCode ?? 0, body })));
          });
          return;
        }
        sha = String(res.headers['x-sha256'] ?? '');
        const out = createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
        res.on('data', (c) => { hash.update(c); size += c.length; });
        res.on('error', (e) => { out.destroy(); reject(e); });
        res.on('aborted', () => { out.destroy(); reject(new Error('the connection dropped mid-file')); });
        out.on('error', reject);
        out.on('finish', () => done());
        res.pipe(out);
      });
      // No bytes for this long = give up (a slow link still progresses; this is idle time).
      req.setTimeout(PART_TIMEOUT_MS, () => req.destroy(new Error('casa stopped sending')));
      req.on('error', reject);
      req.end(JSON.stringify({ sid: o.sid, id, ...(rev !== undefined && rev !== null && rev !== '' ? { rev } : {}) }));
    });
    if (!sha || hash.digest('hex') !== sha) throw new Error('the downloaded bytes do not match the Library\'s checksum; nothing was written');
    if (overwrite) await rename(tmp, target);
    else await link(tmp, target).then(() => unlink(tmp)).catch((e) => { throw new Error(e.code === 'EEXIST' ? `${target} appeared while downloading; not replacing it` : `could not place the file: ${e.code ?? e.message}`); });
  } finally { await unlink(tmp).catch(() => {}); }
  return { size, sha256: sha };
}

export async function libraryGet(o) {
  const a = o.args ?? {};
  const id = String(a.id ?? '').trim();
  if (!id) throw new Error('id is required (the exact item id from library_list)');
  let target = null;
  if (a.download_to !== undefined && a.download_to !== null && String(a.download_to).trim() !== '') target = downloadTarget(o.cwd, a.download_to);
  const b = await act(o, 'get', { id }, 'viewing');
  const lines = [
    `"${b.title}" [${b.project}]  ${b.type}  id ${b.id}`,
    `Link: ${b.link}`,
    ...b.revs.map((r) => `- rev ${r.rev} (id ${r.id}): ${r.filename}  ${fmt(r.size)}  saved ${day(r.saved_at)} by ${r.saved_by}${r.tags?.length ? `  tags: ${r.tags.join(', ')}` : ''}${r.note ? `\n    note: ${String(r.note).slice(0, 300)}` : ''}${r.preview === 'failed' ? '\n    (preview failed)' : ''}`),
  ];
  if (b.shares.length) {
    lines.push('Share links:');
    for (const s of b.shares) {
      const rv = b.revs.find((r) => r.id === s.rev_id)?.rev ?? '?';
      lines.push(s.active ? `- ACTIVE rev ${rv}, ${s.expires_at ? `expires ${day(s.expires_at)}` : 'no expiry'}, ${s.views} view(s): ${s.url}` : `- ${s.revoked_at ? 'revoked' : 'expired'} (rev ${rv})`);
    }
  } else lines.push('No share links.');
  let done = null;
  if (target) {
    const want = a.rev === undefined || a.rev === null || a.rev === '' ? undefined : a.rev;
    done = await download(o, id, want, target, a.overwrite === true);
    const got = want === undefined ? b.revs[0] : b.revs.find((r) => String(r.rev) === String(want) || r.id === String(want));
    lines.push(`Downloaded rev ${got?.rev ?? want ?? 'latest'} (${fmt(done.size)}, sha256 verified) to ${target}`);
  }
  return { text: lines.join('\n'), result: { ...b, downloaded: done ? { path: target, ...done } : null } };
}

export async function libraryDelete(o) {
  const a = o.args ?? {};
  const id = String(a.id ?? '').trim();
  if (!id) throw new Error('id is required (the exact item id)');
  const b = await act(o, 'delete', { id, ...(a.rev !== undefined && a.rev !== null && a.rev !== '' ? { rev: a.rev } : {}) }, 'deleting');
  const what = b.deleted === 'item' ? `item "${b.title}" (project ${b.project}, ${b.revisions.length} revision(s), ${fmt(b.size)})` : `revision ${b.revisions[0]} of "${b.title}" (project ${b.project}, ${fmt(b.size)})`;
  return {
    text: [`Deleted ${what}. Space freed: ${fmt(b.freed_bytes)}.${b.shares_revoked ? ` ${b.shares_revoked} active share link(s) stopped working.` : ''}`, `Recorded in casa's audit log as ${b.by}.`, usageLine(b.usage)].filter(Boolean).join('\n'),
    result: b,
  };
}

export async function libraryShare(o) {
  const a = o.args ?? {};
  const id = String(a.id ?? '').trim();
  if (!id) throw new Error('id is required');
  if (!SAVE_DAYS.includes(Number(a.days))) throw new Error(`days must be 1, 7 or 30 (got ${a.days})`);
  const b = await act(o, 'share', { id, days: Number(a.days), ...(a.rev !== undefined && a.rev !== null && a.rev !== '' ? { rev: a.rev } : {}) }, 'sharing');
  return { text: `Open share link (no sign-in, expires ${day(b.expires_at)}): ${b.url}`, result: b };
}

export async function libraryRevoke(o) {
  const token = String(o.args?.token ?? '').trim();
  if (!token) throw new Error('token is required');
  const b = await act(o, 'revoke', { token }, 'revoking');
  return { text: `Share link revoked${b.revoked_at ? ` (${day(b.revoked_at)})` : ''}; it no longer opens.`, result: b };
}
