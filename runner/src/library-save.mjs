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
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, isAbsolute, resolve } from 'node:path';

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
