/*
 * The Library (docs/library.md): files Devon keeps out of his projects for
 * future reference — drawings, CAD, images, PDFs, office documents. Saving is
 * deliberate (scripts/casa-save or an agent asked to), never automatic.
 *
 *   <data>/library/library.db      items, revisions, derived files, share links
 *   <data>/library/blobs/<sha256>  every original, stored once by content
 *   <data>/library/derived/<sha256>.glb|.svg   what the viewers show for
 *                                  STEP/IGES/BREP (a mesh) and DXF (a drawing)
 *
 * An ITEM is a project + title; saving the same project + title again (or
 * naming the item with `replaces`) stacks a new REVISION under it, so nothing
 * is overwritten. A SHARE is an unguessable token pinned to one revision, with
 * an optional expiry, revocable at any time. Conversion runs in a child
 * process at save time; a failure is recorded and SHOWN, never a blank viewer.
 */
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dxfToSvg } from './dxf-svg.js';

export const LIMITS = {
  uploadBytes: 200 * 1024 * 1024, dxfBytes: 30 * 1024 * 1024, convertBytes: 200 * 1024 * 1024, convertMs: 180_000,
  title: 200, note: 4000, project: 80, tag: 40, tags: 20, filename: 200, savedBy: 80,
};
export const EXPIRY_DAYS = [1, 7, 30] as const;

export type Category = 'drawing' | 'cad' | 'image' | 'pdf' | 'other';
/** How the file is shown: `model` loads the original in the 3D viewer, `cad`
    shows the converted mesh, `dxf` the converted drawing, `none` = download. */
export type View = 'model' | 'cad' | 'svg' | 'dxf' | 'image' | 'pdf' | 'none';
type Kind = { category: Category; view: View; mime: string; convert?: 'step' | 'iges' | 'brep' };

const K = (category: Category, view: View, mime: string, convert?: Kind['convert']): Kind => ({ category, view, mime, ...(convert ? { convert } : {}) });
const EXT: Record<string, Kind> = {
  '.step': K('cad', 'cad', 'model/step', 'step'), '.stp': K('cad', 'cad', 'model/step', 'step'),
  '.iges': K('cad', 'cad', 'model/iges', 'iges'), '.igs': K('cad', 'cad', 'model/iges', 'iges'),
  '.brep': K('cad', 'cad', 'application/octet-stream', 'brep'), '.brp': K('cad', 'cad', 'application/octet-stream', 'brep'),
  '.stl': K('cad', 'model', 'model/stl'), '.obj': K('cad', 'model', 'model/obj'), '.ply': K('cad', 'model', 'application/octet-stream'),
  '.glb': K('cad', 'model', 'model/gltf-binary'), '.gltf': K('cad', 'model', 'model/gltf+json'), '.3mf': K('cad', 'model', 'model/3mf'),
  '.f3d': K('cad', 'none', 'application/octet-stream'), '.fcstd': K('cad', 'none', 'application/octet-stream'),
  '.scad': K('cad', 'none', 'text/plain'), '.sldprt': K('cad', 'none', 'application/octet-stream'), '.sldasm': K('cad', 'none', 'application/octet-stream'),
  '.ipt': K('cad', 'none', 'application/octet-stream'), '.3dm': K('cad', 'none', 'application/octet-stream'),
  '.dxf': K('drawing', 'dxf', 'image/vnd.dxf'), '.svg': K('drawing', 'svg', 'image/svg+xml'), '.dwg': K('drawing', 'none', 'image/vnd.dwg'),
  '.png': K('image', 'image', 'image/png'), '.jpg': K('image', 'image', 'image/jpeg'), '.jpeg': K('image', 'image', 'image/jpeg'),
  '.gif': K('image', 'image', 'image/gif'), '.webp': K('image', 'image', 'image/webp'), '.avif': K('image', 'image', 'image/avif'),
  '.heic': K('image', 'image', 'image/heic'),
  '.pdf': K('pdf', 'pdf', 'application/pdf'),
};
const OTHER: Kind = K('other', 'none', 'application/octet-stream');
export function classify(filename: string): Kind & { ext: string } {
  const ext = extname(filename).toLowerCase();
  return { ext, ...(EXT[ext] ?? OTHER) };
}

export class LibraryError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
const inv = (m: string) => new LibraryError(400, 'invalid', m);
const notFound = () => new LibraryError(404, 'not_found', 'no such item');

export interface Rev {
  id: string; item_id: string; n: number; filename: string; ext: string; category: Category; view: View; mime: string;
  size: number; sha256: string; note: string; tags: string[]; saved_at: number; saved_by: string;
  derived?: { status: 'ok' | 'failed' | 'pending'; error?: string } | null;
}
export interface Item { id: string; project: string; title: string; created_at: number; updated_at: number; head: Rev; revisions: number; shared: number }
export interface Share { token: string; item_id: string; rev_id: string; created_at: number; expires_at: number | null; revoked_at: number | null; created_by: string; views: number; last_view_at: number | null }

export interface SaveMeta { filename?: unknown; project?: unknown; title?: unknown; note?: unknown; tags?: unknown; replaces?: unknown; saved_by?: unknown }
export type Converter = (input: string, output: string, format: 'step' | 'iges' | 'brep') => Promise<void>;

const str = (v: unknown, max: number, what: string, required = false): string => {
  if (v === undefined || v === null) { if (required) throw inv(`${what} is required`); return ''; }
  if (typeof v !== 'string') throw inv(`${what} must be text`);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (required && !s) throw inv(`${what} is required`);
  if (s.length > max) throw inv(`${what} is longer than ${max} characters`);
  return s;
};
export function normTags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : v == null ? [] : null;
  if (!raw) throw inv('tags must be a list');
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== 'string') throw inv('tags must be text');
    const s = t.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
    if (!s) continue;
    if (s.length > LIMITS.tag || !/^[\p{L}\p{N}][\p{L}\p{N}._+-]*$/u.test(s)) throw inv(`tag ${JSON.stringify(t)} is not valid (letters, digits, . _ + -; up to ${LIMITS.tag})`);
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > LIMITS.tags) throw inv(`at most ${LIMITS.tags} tags`);
  return out;
}
const safeName = (s: string) => s.replace(/[/\\]/g, '_').replace(/^\.+/, '').trim();
const newId = () => randomBytes(8).toString('hex');

/** The default converter: dist/library-convert.js in a child process, with a time limit. */
export const childConverter: Converter = (input, output, format) => new Promise((resolve, reject) => {
  const script = fileURLToPath(new URL('./library-convert.js', import.meta.url));
  execFile(process.execPath, ['--max-old-space-size=3072', script, input, output, format],
    { timeout: LIMITS.convertMs, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }, (err, _out, errOut) => {
      if (!err) return resolve();
      const last = String(errOut || '').trim().split('\n').filter(Boolean).pop();
      reject(new Error((err as { killed?: boolean }).killed ? `conversion took longer than ${LIMITS.convertMs / 1000} s` : (last || err.message).slice(0, 300)));
    });
});

export class Library {
  readonly dir: string;
  private db: Database.Database;
  private now: () => number;
  private convert: Converter;
  private inflight = new Map<string, Promise<void>>();

  constructor(opts: { dataDir: string; now?: () => number; convert?: Converter }) {
    this.dir = join(opts.dataDir, 'library');
    for (const d of ['blobs', 'derived', 'tmp']) mkdirSync(join(this.dir, d), { recursive: true });
    this.now = opts.now ?? Date.now;
    this.convert = opts.convert ?? childConverter;
    this.db = new Database(join(this.dir, 'library.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, key TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS items_key ON items(key);
      CREATE TABLE IF NOT EXISTS revs (id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, n INTEGER NOT NULL,
        filename TEXT NOT NULL, ext TEXT NOT NULL, category TEXT NOT NULL, view TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
        sha256 TEXT NOT NULL, note TEXT NOT NULL, tags TEXT NOT NULL, saved_at INTEGER NOT NULL, saved_by TEXT NOT NULL, UNIQUE(item_id, n));
      CREATE TABLE IF NOT EXISTS derived (sha256 TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, error TEXT, made_at INTEGER NOT NULL,
        PRIMARY KEY (sha256, kind));
      CREATE TABLE IF NOT EXISTS shares (token TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        rev_id TEXT NOT NULL REFERENCES revs(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER,
        created_by TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, last_view_at INTEGER);`);
  }
  close(): void { this.db.close(); }

  blobPath(sha: string): string { return join(this.dir, 'blobs', sha); }
  derivedPath(sha: string, kind: 'glb' | 'svg'): string { return join(this.dir, 'derived', `${sha}.${kind}`); }
  static derivedKind(view: View): 'glb' | 'svg' | null { return view === 'cad' ? 'glb' : view === 'dxf' ? 'svg' : null; }

  private rev(row: any): Rev {
    const r: Rev = { ...row, tags: JSON.parse(row.tags) };
    const kind = Library.derivedKind(r.view);
    if (kind) {
      const d = this.db.prepare('SELECT status, error FROM derived WHERE sha256 = ? AND kind = ?').get(r.sha256, kind) as { status: 'ok' | 'failed'; error: string | null } | undefined;
      r.derived = d ? { status: d.status, ...(d.error ? { error: d.error } : {}) } : { status: 'pending' };
    }
    return r;
  }

  /** Stream an upload to disk (hashing and size-capping it), then file it as an item or a new revision. */
  async save(body: Readable, meta: SaveMeta): Promise<{ item: Item; rev: Rev; created: boolean }> {
    const filename = safeName(str(meta.filename, LIMITS.filename, 'filename', true));
    const project = str(meta.project, LIMITS.project, 'project', true);
    const title = str(meta.title, LIMITS.title, 'title') || filename.replace(/\.[^.]+$/, '');
    const note = str(meta.note, LIMITS.note, 'note');
    const savedBy = str(meta.saved_by, LIMITS.savedBy, 'saved_by') || 'unknown';
    const replaces = str(meta.replaces, 40, 'replaces');
    let tags = meta.tags === undefined ? null : normTags(meta.tags);
    if (!filename) throw inv('filename is required');
    let target: { id: string } | undefined;
    if (replaces) {
      target = this.db.prepare('SELECT id FROM items WHERE id = ?').get(replaces) as { id: string } | undefined;
      if (!target) throw new LibraryError(404, 'not_found', `no item ${replaces} to replace`);
    }

    const tmp = join(this.dir, 'tmp', `${newId()}.part`);
    const hash = createHash('sha256'); let size = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(tmp, { mode: 0o640 });
        const fail = (e: Error) => { body.unpipe?.(out); out.destroy(); body.resume?.(); reject(e); };
        body.on('data', (c: Buffer) => {
          size += c.length;
          if (size > LIMITS.uploadBytes) return fail(new LibraryError(413, 'too_large', `the file is larger than ${LIMITS.uploadBytes / 1048576} MB`));
          hash.update(c);
        });
        body.on('error', fail); out.on('error', fail);
        out.on('finish', resolve);
        body.pipe(out);
      });
      if (size === 0) throw inv('the file is empty');
    } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
    const sha = hash.digest('hex');
    const blob = this.blobPath(sha);
    if (await stat(blob).catch(() => null)) await unlink(tmp); else await rename(tmp, blob);

    const kind = classify(filename);
    await this.derive(sha, kind.view, kind.convert);

    const now = this.now();
    const key = `${project.toLowerCase()}\u0000${title.toLowerCase()}`;
    const tx = this.db.transaction(() => {
      target ??= this.db.prepare('SELECT id FROM items WHERE key = ? ORDER BY created_at LIMIT 1').get(key) as { id: string } | undefined;
      const created = !target;
      const itemId = target?.id ?? newId();
      if (created) this.db.prepare('INSERT INTO items (id, project, title, key, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(itemId, project, title, key, now, now);
      else this.db.prepare('UPDATE items SET project = ?, title = ?, key = ?, updated_at = ? WHERE id = ?').run(project, title, key, now, itemId);
      const prev = this.db.prepare('SELECT n, tags FROM revs WHERE item_id = ? ORDER BY n DESC LIMIT 1').get(itemId) as { n: number; tags: string } | undefined;
      tags ??= prev ? JSON.parse(prev.tags) : [];
      const revId = newId();
      this.db.prepare(`INSERT INTO revs (id, item_id, n, filename, ext, category, view, mime, size, sha256, note, tags, saved_at, saved_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(revId, itemId, (prev?.n ?? 0) + 1, filename, kind.ext, kind.category, kind.view, kind.mime, size, sha, note, JSON.stringify(tags), now, savedBy);
      return { itemId, revId, created };
    });
    const r = tx();
    return { item: this.item(r.itemId)!, rev: this.getRev(r.revId)!, created: r.created };
  }

  /** Make the viewer's file for a revision (cached by content hash). Failures are recorded, not thrown. */
  async derive(sha: string, view: View, convert?: 'step' | 'iges' | 'brep', force = false): Promise<void> {
    const kind = Library.derivedKind(view);
    if (!kind) return;
    if (!force && this.db.prepare('SELECT 1 FROM derived WHERE sha256 = ? AND kind = ?').get(sha, kind)) return;
    const key = `${sha}.${kind}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const job = (async () => {
      const out = this.derivedPath(sha, kind);
      const record = (status: 'ok' | 'failed', error: string | null) =>
        this.db.prepare('INSERT OR REPLACE INTO derived (sha256, kind, status, error, made_at) VALUES (?,?,?,?,?)').run(sha, kind, status, error, this.now());
      try {
        const st = await stat(this.blobPath(sha));
        if (kind === 'svg') {
          if (st.size > LIMITS.dxfBytes) throw new Error(`DXF drawings over ${LIMITS.dxfBytes / 1048576} MB are not previewed`);
          const r = dxfToSvg(await readFile(this.blobPath(sha), 'latin1'));
          await writeFile(`${out}.tmp`, r.svg); await rename(`${out}.tmp`, out);
        } else {
          if (st.size > LIMITS.convertBytes) throw new Error('the file is too large to convert');
          await this.convert(this.blobPath(sha), `${out}.tmp`, convert ?? 'step');
          await rename(`${out}.tmp`, out);
        }
        record('ok', null);
      } catch (e) {
        await unlink(`${out}.tmp`).catch(() => {});
        record('failed', String((e as Error)?.message ?? e).slice(0, 300) || 'conversion failed');
      }
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  async reconvert(itemId: string, revId?: string): Promise<Rev> {
    const r = this.pickRev(itemId, revId);
    if (!Library.derivedKind(r.view)) throw inv('this file has nothing to convert');
    await this.derive(r.sha256, r.view, classify(r.filename).convert, true);
    return this.getRev(r.id)!;
  }

  private itemRow(row: any): Item | null {
    if (!row) return null;
    const head = this.db.prepare('SELECT * FROM revs WHERE item_id = ? ORDER BY n DESC LIMIT 1').get(row.id);
    if (!head) return null;
    const c = this.db.prepare('SELECT COUNT(*) AS n FROM revs WHERE item_id = ?').get(row.id) as { n: number };
    const s = this.db.prepare('SELECT COUNT(*) AS n FROM shares WHERE item_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)').get(row.id, this.now()) as { n: number };
    return { id: row.id, project: row.project, title: row.title, created_at: row.created_at, updated_at: row.updated_at, head: this.rev(head), revisions: c.n, shared: s.n };
  }
  item(id: string): Item | null { return this.itemRow(this.db.prepare('SELECT * FROM items WHERE id = ?').get(id)); }
  getRev(id: string): Rev | null { const r = this.db.prepare('SELECT * FROM revs WHERE id = ?').get(id); return r ? this.rev(r) : null; }
  pickRev(itemId: string, revId?: string): Rev {
    const row = revId
      ? this.db.prepare('SELECT * FROM revs WHERE id = ? AND item_id = ?').get(revId, itemId)
      : this.db.prepare('SELECT * FROM revs WHERE item_id = ? ORDER BY n DESC LIMIT 1').get(itemId);
    if (!row) throw notFound();
    return this.rev(row);
  }

  list(): Item[] {
    return (this.db.prepare('SELECT * FROM items ORDER BY updated_at DESC').all() as any[]).map((r) => this.itemRow(r)).filter((x): x is Item => !!x);
  }

  detail(id: string): Item & { revs: Rev[]; shares: Share[] } {
    const it = this.item(id);
    if (!it) throw notFound();
    const revs = (this.db.prepare('SELECT * FROM revs WHERE item_id = ? ORDER BY n DESC').all(id) as any[]).map((r) => this.rev(r));
    const shares = this.db.prepare('SELECT * FROM shares WHERE item_id = ? ORDER BY created_at DESC').all(id) as Share[];
    return { ...it, revs, shares };
  }

  /** Delete a whole item, or one revision of it (the last revision takes the item with it). Unreferenced files go too. */
  async remove(id: string, revId?: string): Promise<{ deleted: 'item' | 'revision' }> {
    if (!this.item(id)) throw notFound();
    const before = new Set((this.db.prepare('SELECT DISTINCT sha256 FROM revs WHERE item_id = ?').all(id) as { sha256: string }[]).map((r) => r.sha256));
    let deleted: 'item' | 'revision' = 'item';
    this.db.transaction(() => {
      if (revId) {
        if (!this.db.prepare('DELETE FROM revs WHERE id = ? AND item_id = ?').run(revId, id).changes) throw notFound();
        if ((this.db.prepare('SELECT COUNT(*) AS n FROM revs WHERE item_id = ?').get(id) as { n: number }).n > 0) { deleted = 'revision'; return; }
      }
      this.db.prepare('DELETE FROM items WHERE id = ?').run(id);
    })();
    for (const sha of before) {
      if (this.db.prepare('SELECT 1 FROM revs WHERE sha256 = ?').get(sha)) continue;
      await unlink(this.blobPath(sha)).catch(() => {});
      for (const k of ['glb', 'svg'] as const) await unlink(this.derivedPath(sha, k)).catch(() => {});
      this.db.prepare('DELETE FROM derived WHERE sha256 = ?').run(sha);
    }
    return { deleted };
  }

  /** A new open link to one revision (the latest unless named). `days` null = no expiry. */
  share(itemId: string, opts: { rev?: unknown; days?: unknown; by?: string } = {}): Share {
    const rev = this.pickRev(itemId, typeof opts.rev === 'string' && opts.rev ? opts.rev : undefined);
    let expires: number | null = null;
    if (opts.days !== undefined && opts.days !== null && opts.days !== 0 && opts.days !== 'never') {
      const d = Number(opts.days);
      if (!(EXPIRY_DAYS as readonly number[]).includes(d)) throw inv(`expiry must be one of ${EXPIRY_DAYS.join(', ')} days, or never`);
      expires = this.now() + d * 86_400_000;
    }
    const s: Share = { token: randomBytes(24).toString('base64url'), item_id: itemId, rev_id: rev.id, created_at: this.now(), expires_at: expires,
      revoked_at: null, created_by: (opts.by ?? 'unknown').slice(0, 80), views: 0, last_view_at: null };
    this.db.prepare('INSERT INTO shares (token, item_id, rev_id, created_at, expires_at, revoked_at, created_by) VALUES (?,?,?,?,?,NULL,?)')
      .run(s.token, s.item_id, s.rev_id, s.created_at, s.expires_at, s.created_by);
    return s;
  }

  revoke(token: string): Share {
    const s = this.db.prepare('SELECT * FROM shares WHERE token = ?').get(token) as Share | undefined;
    if (!s) throw new LibraryError(404, 'not_found', 'no such link');
    if (s.revoked_at === null) this.db.prepare('UPDATE shares SET revoked_at = ? WHERE token = ?').run(this.now(), token);
    return this.db.prepare('SELECT * FROM shares WHERE token = ?').get(token) as Share;
  }

  static TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
  /** The public side: a live token -> what it may show. Anything else (unknown, revoked, expired, malformed) is null. */
  openShare(token: string, count = false): { share: Share; rev: Rev; title: string } | null {
    if (!Library.TOKEN_RE.test(token)) return null;
    const s = this.db.prepare('SELECT * FROM shares WHERE token = ?').get(token) as Share | undefined;
    if (!s || s.revoked_at !== null || (s.expires_at !== null && s.expires_at <= this.now())) return null;
    const rev = this.getRev(s.rev_id);
    const it = this.db.prepare('SELECT title FROM items WHERE id = ?').get(s.item_id) as { title: string } | undefined;
    if (!rev || !it) return null;
    if (count) this.db.prepare('UPDATE shares SET views = views + 1, last_view_at = ? WHERE token = ?').run(this.now(), token);
    return { share: s, rev, title: it.title };
  }
}
