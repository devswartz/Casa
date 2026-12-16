/*
 * The Library (docs/library.md): files Devon keeps out of his projects for
 * future reference — drawings, CAD, images, PDFs, office documents. Saving is
 * deliberate (scripts/casa-save or an agent asked to), never automatic.
 *
 *   <data>/library/library.db      items, revisions, derived files, share links
 *   <data>/library/blobs/<sha256>  every original, stored once by content
 *   <data>/library/derived/<sha256>.glb|.svg   what the viewers show for
 *                                  STEP/IGES/BREP (a mesh) and DXF (a drawing)
 *   <data>/library/derived/<sha256>.thumb-<view>.webp   the grid's thumbnail
 *                                  (made at save time, or on first request)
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
import { createWriteStream, mkdirSync, renameSync, statSync } from 'node:fs';
import { readFile, rename, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dxfToSvg } from './dxf-svg.js';
import { sniff } from './library-derive.js';
import { openSync, readSync, closeSync } from 'node:fs';

const MB = 1024 * 1024, GB = 1024 * MB;
/** An env byte count: unset = the default; anything that is not a whole number is an error at startup, never a silent default. */
function envBytes(name: string, def: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name}=${JSON.stringify(raw)} is not a whole number of bytes${min > 0 ? ' above zero' : ''}`);
  return n;
}
/** Human size for the reasons people read: 612 MB, 3.8 GB. */
export function fmtBytes(n: number): string {
  const f = (v: number) => (Math.round(v * 10) / 10).toString();
  return n >= GB ? `${f(n / GB)} GB` : n >= MB ? `${f(n / MB)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
}
export interface Caps { totalBytes: number; fileBytes: number; minFreeBytes: number }
/** Storage caps from the environment (docs/library.md "Storage cap"). */
export function capsFromEnv(): Caps {
  return { totalBytes: envBytes('CASA_LIBRARY_MAX_BYTES', 4 * GB, 1), fileBytes: envBytes('CASA_LIBRARY_MAX_FILE_BYTES', 500 * MB, 1), minFreeBytes: envBytes('CASA_LIBRARY_MIN_FREE_BYTES', 3 * GB, 0) };
}

export const LIMITS = {
  /** Largest single file (CASA_LIBRARY_MAX_FILE_BYTES, default 500 MB). Read per save, so tests may change it. */
  uploadBytes: capsFromEnv().fileBytes, dxfBytes: 30 * 1024 * 1024, convertBytes: 200 * 1024 * 1024, convertMs: 180_000,
  /** Thumbnails: largest source read, time limit, and how many are made at once (a first visit asks for many). */
  thumbBytes: 200 * 1024 * 1024, thumbMs: 60_000, thumbJobs: 2,
  title: 200, note: 4000, project: 80, tag: 40, tags: 20, filename: 200, savedBy: 80,
};
export const EXPIRY_DAYS = [1, 7, 30] as const;

export type Category = 'drawing' | 'cad' | 'image' | 'pdf' | 'audio' | 'video' | 'text' | 'archive' | 'other';
/** How the file is shown: `model` loads the original in the 3D viewer, `cad`
    shows the converted mesh, `dxf` the converted drawing, `none` = download. */
export type View = 'model' | 'cad' | 'svg' | 'dxf' | 'image' | 'pdf' | 'markdown' | 'html' | 'audio' | 'video' | 'text' | 'archive' | 'office' | 'binary' | 'none';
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
  '.md': K('other', 'markdown', 'text/markdown'), '.markdown': K('other', 'markdown', 'text/markdown'),
  '.html': K('other', 'html', 'text/html'), '.htm': K('other', 'html', 'text/html'),
};

const AUDIO: [string, string][] = [['.wav', 'audio/wav'], ['.mp3', 'audio/mpeg'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'], ['.ogg', 'audio/ogg'], ['.oga', 'audio/ogg'], ['.opus', 'audio/ogg'], ['.flac', 'audio/flac'], ['.weba', 'audio/webm']];
const VIDEO: [string, string][] = [['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm'], ['.ogv', 'video/ogg']];
const TEXT = ['.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.xml', '.ps1', '.psm1', '.sh', '.bash', '.zsh', '.bat', '.cmd',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.sql', '.c', '.h', '.cpp', '.hpp', '.cs', '.java', '.go', '.rs', '.rb', '.php', '.lua', '.diff', '.patch', '.rst', '.tex', '.properties', '.gcode', '.nc', '.srt', '.vtt', '.gitignore'];
const ARCHIVE = [['.zip', 'application/zip'], ['.tar', 'application/x-tar'], ['.tgz', 'application/gzip'], ['.gz', 'application/gzip'], ['.bz2', 'application/x-bzip2'], ['.xz', 'application/x-xz'], ['.7z', 'application/x-7z-compressed'], ['.rar', 'application/vnd.rar']] as const;
const OFFICE: [string, string][] = [['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'], ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'], ['.doc', 'application/msword'], ['.xls', 'application/vnd.ms-excel'], ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.odt', 'application/vnd.oasis.opendocument.text'], ['.ods', 'application/vnd.oasis.opendocument.spreadsheet'], ['.odp', 'application/vnd.oasis.opendocument.presentation'], ['.rtf', 'application/rtf']];
const BINARY = ['.exe', '.dll', '.msi', '.so', '.dylib', '.app', '.dmg', '.apk', '.appimage', '.x86_64', '.bin', '.elf', '.deb', '.rpm', '.iso', '.pck'];
for (const [e, m] of AUDIO) EXT[e] = K('audio', 'audio', m);
for (const [e, m] of VIDEO) EXT[e] = K('video', 'video', m);
for (const e of TEXT) EXT[e] = K('text', 'text', 'text/plain');
for (const [e, m] of ARCHIVE) EXT[e] = K('archive', e === '.zip' || e === '.tar' || e === '.tgz' || e === '.gz' ? 'archive' : 'none', m);
for (const [e, m] of OFFICE) EXT[e] = K('other', 'office', m);
for (const e of BINARY) EXT[e] = K('other', 'binary', 'application/octet-stream');
const OTHER: Kind = K('other', 'none', 'application/octet-stream');
export function classify(filename: string): Kind & { ext: string } {
  let ext = extname(filename).toLowerCase();
  if (/\.tar\.gz$/i.test(filename)) ext = '.tgz';   // one extension for the pair, like the viewer's label
  // A .gz that is not a tar (a gzipped log) is not listable: download.
  const k = EXT[ext] ?? OTHER;
  if (ext === '.gz') return { ext, ...K('archive', 'none', 'application/gzip') };
  return { ext, ...k };
}
/** classify(), and for a file whose extension tells nothing, what its first bytes say (a voice trial saved as "take1", a log with no suffix). */
export function classifyFile(filename: string, path: string): Kind & { ext: string } {
  const k = classify(filename);
  if (k.view !== 'none' || k.ext in EXT) return k;
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(4096); const n = readSync(fd, buf, 0, 4096, 0);
      const s = sniff(buf.subarray(0, n));
      if (s) return { ...k, category: s.category, view: s.view, mime: s.mime };
    } finally { closeSync(fd); }
  } catch { /* unreadable: stays a download */ }
  return k;
}
export class LibraryError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}
const inv = (m: string) => new LibraryError(400, 'invalid', m);
const notFound = () => new LibraryError(404, 'not_found', 'no such item');

export interface Rev {
  id: string; item_id: string; n: number; filename: string; ext: string; category: Category; view: View; mime: string;
  size: number; sha256: string; note: string; tags: string[]; saved_at: number; saved_by: string;
  derived?: { status: 'ok' | 'failed' | 'pending'; error?: string } | null;
  /** The thumbnail: made, failed (the grid shows a type icon), or not made yet (made on first request). Absent = this type has none. */
  thumb?: 'ok' | 'failed' | 'pending';
}
export interface Item { id: string; project: string; title: string; created_at: number; updated_at: number; head: Rev; revisions: number; shared: number }
export interface Share { token: string; item_id: string; rev_id: string; created_at: number; expires_at: number | null; revoked_at: number | null; created_by: string; views: number; last_view_at: number | null }

/** One link to several files: each pinned to a revision (the latest when the link was made). */
export interface BundleFile { n: number; item_id: string; title: string; rev: Rev }
export interface Bundle { token: string; created_at: number; expires_at: number | null; revoked_at: number | null; created_by: string; views: number; last_view_at: number | null; files: BundleFile[] }
export const BUNDLE_MAX_FILES = 100;

export interface SaveMeta { filename?: unknown; project?: unknown; title?: unknown; note?: unknown; tags?: unknown; replaces?: unknown; saved_by?: unknown }
export interface Usage {
  /** Bytes held: each stored original once, plus the converted files made from them. */
  used_bytes: number; limit_bytes: number; file_limit_bytes: number; min_free_bytes: number; free_bytes: number; files: number;
}
export type Converter = (input: string, output: string, format: 'step' | 'iges' | 'brep') => Promise<void>;
export type ThumbKind = 'image' | 'pdf' | 'svg' | 'stl' | 'obj' | 'glb';
/** Writes a WebP thumbnail of `input` to `output`, or throws the reason. `zUp` for CAD formats (Z is up in STEP/STL). */
export type Thumbnailer = (input: string, output: string, kind: ThumbKind, zUp: boolean) => Promise<void>;
/** Which views get a thumbnail, from what. `from: 'derived'` = the converted file (DXF's SVG, STEP's GLB). */
export function thumbSource(view: View, ext: string): { kind: ThumbKind; from: 'blob' | 'derived'; zUp: boolean } | null {
  if (view === 'image') return { kind: 'image', from: 'blob', zUp: false };
  if (view === 'pdf') return { kind: 'pdf', from: 'blob', zUp: false };
  if (view === 'svg') return { kind: 'svg', from: 'blob', zUp: false };
  if (view === 'dxf') return { kind: 'svg', from: 'derived', zUp: false };
  if (view === 'cad') return { kind: 'glb', from: 'derived', zUp: true };
  if (view === 'model' && (ext === '.stl' || ext === '.obj' || ext === '.glb')) return { kind: ext.slice(1) as ThumbKind, from: 'blob', zUp: ext === '.stl' };
  return null;
}
const THUMB_VIEWS: View[] = ['image', 'pdf', 'svg', 'dxf', 'cad', 'model'];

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

/** The default thumbnailer: the same child script, `thumb` mode, with a shorter time limit. */
export const childThumbnailer: Thumbnailer = (input, output, kind, zUp) => new Promise((resolve, reject) => {
  const script = fileURLToPath(new URL('./library-convert.js', import.meta.url));
  execFile(process.execPath, ['--max-old-space-size=2048', script, 'thumb', input, output, kind, zUp ? 'zup' : 'yup'],
    { timeout: LIMITS.thumbMs, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' }, (err, _out, errOut) => {
      if (!err) return resolve();
      const last = String(errOut || '').trim().split('\n').filter(Boolean).pop();
      reject(new Error((err as { killed?: boolean }).killed ? `the thumbnail took longer than ${LIMITS.thumbMs / 1000} s` : (last || err.message).slice(0, 300)));
    });
});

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
  private thumbnail: Thumbnailer;
  private log: (msg: string) => void;
  private inflight = new Map<string, Promise<void>>();
  private thumbQueue: (() => void)[] = [];
  private thumbRunning = 0;
  readonly caps: Caps;
  private explicitFileCap: number | undefined;
  /** One file's cap: an explicit option, else LIMITS.uploadBytes (the env value; read per save). */
  private fileCap(): number { return this.explicitFileCap ?? LIMITS.uploadBytes; }
  private freeBytes: () => Promise<number>;
  /** Uploads being streamed right now (bytes so far), and blobs landed but not yet filed in the database. Both count against the caps. */
  private active = new Set<{ n: number }>();
  private landing = new Map<string, number>();

  constructor(opts: { dataDir: string; now?: () => number; convert?: Converter; thumbnail?: Thumbnailer; log?: (msg: string) => void; caps?: Partial<Caps>; freeBytes?: () => Promise<number> }) {
    this.caps = { ...capsFromEnv(), ...opts.caps };
    this.explicitFileCap = opts.caps?.fileBytes;
    this.freeBytes = opts.freeBytes ?? (async () => { const f = await statfs(this.dir); return Number(f.bavail) * Number(f.bsize); });
    this.dir = join(opts.dataDir, 'library');
    for (const d of ['blobs', 'derived', 'tmp']) mkdirSync(join(this.dir, d), { recursive: true });
    this.now = opts.now ?? Date.now;
    this.convert = opts.convert ?? childConverter;
    this.thumbnail = opts.thumbnail ?? childThumbnailer;
    this.log = opts.log ?? ((m) => console.warn(m));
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
        created_by TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, last_view_at INTEGER);
      CREATE TABLE IF NOT EXISTS bundles (token TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER,
        created_by TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, last_view_at INTEGER);
      CREATE TABLE IF NOT EXISTS bundle_items (token TEXT NOT NULL REFERENCES bundles(token) ON DELETE CASCADE, pos INTEGER NOT NULL,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, rev_id TEXT NOT NULL REFERENCES revs(id) ON DELETE CASCADE,
        PRIMARY KEY (token, pos));`);
  }
  close(): void { this.db.close(); }

  blobPath(sha: string): string { return join(this.dir, 'blobs', sha); }
  derivedPath(sha: string, kind: 'glb' | 'svg'): string { return join(this.dir, 'derived', `${sha}.${kind}`); }
  static derivedKind(view: View): 'glb' | 'svg' | null { return view === 'cad' ? 'glb' : view === 'dxf' ? 'svg' : null; }
  /** Keyed by view as well as content: the same bytes saved as two types would be drawn differently. */
  thumbPath(sha: string, view: View): string { return join(this.dir, 'derived', `${sha}.thumb-${view}.webp`); }

  private rev(row: any): Rev {
    const r: Rev = { ...row, tags: JSON.parse(row.tags) };
    // Revisions saved before Markdown/HTML had viewers are stored as 'none': show them with the viewer their extension earns now.
    if (r.view === 'none') {
      const k = classifyFile(r.filename, this.blobPath(r.sha256));
      if (k.view !== 'none') { r.view = k.view; r.category = k.category; r.mime = k.mime; }
    }
    const kind = Library.derivedKind(r.view);
    if (kind) {
      const d = this.db.prepare('SELECT status, error FROM derived WHERE sha256 = ? AND kind = ?').get(r.sha256, kind) as { status: 'ok' | 'failed'; error: string | null } | undefined;
      r.derived = d ? { status: d.status, ...(d.error ? { error: d.error } : {}) } : { status: 'pending' };
    }
    if (thumbSource(r.view, r.ext)) {
      const t = this.db.prepare('SELECT status FROM derived WHERE sha256 = ? AND kind = ?').get(r.sha256, `thumb-${r.view}`) as { status: 'ok' | 'failed' } | undefined;
      r.thumb = t?.status ?? 'pending';
    }
    return r;
  }

  private derivedBytes(sha: string): number {
    let n = 0;
    for (const k of ['glb', 'svg'] as const) { try { n += statSync(this.derivedPath(sha, k)).size; } catch { /* none */ } }
    for (const v of THUMB_VIEWS) { try { n += statSync(this.thumbPath(sha, v)).size; } catch { /* none */ } }
    return n;
  }
  /** Bytes the Library holds: every distinct stored original once (dedup), plus its converted files and thumbnails. Live, so a delete frees at once. */
  private usedBytes(): { used: number; files: number } {
    const seen = new Map<string, number>((this.db.prepare('SELECT sha256, MAX(size) AS size FROM revs GROUP BY sha256').all() as { sha256: string; size: number }[]).map((r) => [r.sha256, r.size]));
    for (const [sha, n] of this.landing) if (!seen.has(sha)) seen.set(sha, n);
    let used = 0;
    for (const [sha, n] of seen) used += n + this.derivedBytes(sha);
    return { used, files: seen.size };
  }
  async usage(): Promise<Usage> {
    const { used, files } = this.usedBytes();
    return { used_bytes: used, limit_bytes: this.caps.totalBytes, file_limit_bytes: this.fileCap(), min_free_bytes: this.caps.minFreeBytes, free_bytes: await this.freeBytes(), files };
  }
  /** Would `more` extra bytes (on top of `held`, what is already counted) break a cap? Throws the 413 with the reason. */
  private async admit(more: number, held: number, what: string, claim?: string): Promise<void> {
    const free = await this.freeBytes();   // the only await: everything below, including the claim, runs in one turn
    const file = this.fileCap();
    if (more > file) throw new LibraryError(413, 'file_too_large', `${what} is ${fmtBytes(more)}, over the ${fmtBytes(file)} limit for one file.`, { limit: 'file', limit_bytes: file, size_bytes: more });
    const used = this.usedBytes().used + held;
    if (used + more > this.caps.totalBytes) {
      throw new LibraryError(413, 'library_full', `The Library is ${fmtBytes(used)} of ${fmtBytes(this.caps.totalBytes)} full; ${what} (${fmtBytes(more)}) would not fit. Delete something from the Library first.`,
        { limit: 'total', used_bytes: used, limit_bytes: this.caps.totalBytes, size_bytes: more });
    }
    if (free - more < this.caps.minFreeBytes) {
      throw new LibraryError(413, 'disk_low', `Saving ${what} (${fmtBytes(more)}) would leave ${fmtBytes(Math.max(0, free - more))} free on the disk; at least ${fmtBytes(this.caps.minFreeBytes)} must stay free.`,
        { limit: 'disk', free_bytes: free, min_free_bytes: this.caps.minFreeBytes, size_bytes: more });
    }
    if (claim) this.landing.set(claim, more);
  }
  /** The early refusal, before any bytes are read: from the size the client declared (Content-Length). */
  async precheck(declared: number): Promise<void> {
    if (Number.isFinite(declared) && declared > 0) await this.admit(declared, 0, 'this file');
  }

  /** Stream an upload to disk (hashing and size-capping it), then file it as an item or a new revision. */
  async save(body: Readable, meta: SaveMeta, declared?: number): Promise<{ item: Item; rev: Rev; created: boolean }> {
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

    if (declared !== undefined) await this.precheck(declared);

    const tmp = join(this.dir, 'tmp', `${newId()}.part`);
    const hash = createHash('sha256'); let size = 0;
    const mine = { n: 0 }; this.active.add(mine);
    // Snapshot of what is held; other uploads in flight are added live. The final check below is the exact one.
    const held = this.usedBytes().used;
    let lastDiskCheck = 0, checking = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(tmp, { mode: 0o640 });
        // Reject only once the file is closed: destroy() on a stream whose open() is still
        // in flight creates the file AFTER the caller's unlink, leaving a stray .part.
        let failed = false;   // the first error wins; later ones (a write into the destroyed stream) are noise
        const fail = (e: Error) => {
          if (failed) return;
          failed = true;
          body.unpipe?.(out); body.resume?.();
          if (out.closed) return reject(e);
          out.once('close', () => reject(e)); out.destroy();
        };
        body.on('data', (c: Buffer) => {
          size += c.length; mine.n = size;
          const fileCap = this.fileCap();
          if (size > fileCap) return fail(new LibraryError(413, 'file_too_large', `this file is over the ${fmtBytes(fileCap)} limit for one file (stopped after ${fmtBytes(size)}).`, { limit: 'file', limit_bytes: fileCap, size_bytes: size }));
          let others = 0; for (const a of this.active) if (a !== mine) others += a.n;
          if (held + others + size > this.caps.totalBytes) {
            return fail(new LibraryError(413, 'library_full', `The Library is ${fmtBytes(held + others)} of ${fmtBytes(this.caps.totalBytes)} full; this file would not fit (stopped after ${fmtBytes(size)}). Delete something from the Library first.`,
              { limit: 'total', used_bytes: held + others, limit_bytes: this.caps.totalBytes, size_bytes: size }));
          }
          if (size - lastDiskCheck >= 16 * MB && !checking) {   // free space is a syscall: look every 16 MB
            lastDiskCheck = size; checking = true;
            this.freeBytes().then((free) => {
              if (free < this.caps.minFreeBytes) fail(new LibraryError(413, 'disk_low', `the disk is down to ${fmtBytes(free)} free while saving this file (${fmtBytes(size)} so far); at least ${fmtBytes(this.caps.minFreeBytes)} must stay free.`,
                { limit: 'disk', free_bytes: free, min_free_bytes: this.caps.minFreeBytes, size_bytes: size }));
            }, () => {}).finally(() => { checking = false; });
          }
          hash.update(c);
        });
        body.on('error', fail); out.on('error', fail);
        out.on('finish', resolve);
        body.pipe(out);
      });
      if (size === 0) throw inv('the file is empty');
    } catch (e) { this.active.delete(mine); await unlink(tmp).catch(() => {}); throw e; }
    this.active.delete(mine);
    const sha = hash.digest('hex');
    const blob = this.blobPath(sha);
    const isNew = !this.landing.has(sha) && !this.db.prepare('SELECT 1 FROM revs WHERE sha256 = ?').get(sha);
    if (isNew) {
      // The exact check, with every finished save counted (the claim is made in the same turn as the check, so two saves cannot both squeeze in).
      try { await this.admit(size, 0, 'this file', sha); } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
      renameSync(tmp, blob);
    } else await unlink(tmp).catch(() => {});
    try {

    const kind = classifyFile(filename, blob);
    await this.derive(sha, kind.view, kind.convert);
    await this.makeThumb(sha, kind.view, kind.ext);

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
    } finally { if (isNew) this.landing.delete(sha); }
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
          await writeFile(`${out}.tmp`, r.svg);
        } else {
          if (st.size > LIMITS.convertBytes) throw new Error('the file is too large to convert');
          await this.convert(this.blobPath(sha), `${out}.tmp`, convert ?? 'step');
        }
        // The converted file counts against the caps like the original: over one, it is dropped and the preview says why.
        const made = (await stat(`${out}.tmp`)).size;
        const had = statSync(out, { throwIfNoEntry: false })?.size ?? 0;
        const used = this.usedBytes().used - had + made;
        if (used > this.caps.totalBytes) throw new Error(`no preview: it would take the Library over its ${fmtBytes(this.caps.totalBytes)} limit (${fmtBytes(used)} used)`);
        const free = await this.freeBytes();
        if (free - made < this.caps.minFreeBytes) throw new Error(`no preview: it would leave less than ${fmtBytes(this.caps.minFreeBytes)} free on the disk`);
        await rename(`${out}.tmp`, out);
        record('ok', null);
      } catch (e) {
        await unlink(`${out}.tmp`).catch(() => {});
        record('failed', String((e as Error)?.message ?? e).slice(0, 300) || 'conversion failed');
      }
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  /** Run thumbnail jobs a few at a time: opening the Library on a store of old items asks for all of them at once. */
  private async thumbSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.thumbRunning >= LIMITS.thumbJobs) await new Promise<void>((res) => this.thumbQueue.push(res));
    this.thumbRunning++;
    try { return await fn(); } finally { this.thumbRunning--; this.thumbQueue.shift()?.(); }
  }

  /**
   * Make (or remake) the grid thumbnail for one stored file. Cached by content hash
   * and view, counted in the storage caps like any converted file. Never throws:
   * a failure is recorded, LOGGED, and the grid shows the type's icon instead.
   */
  async makeThumb(sha: string, view: View, ext: string, force = false): Promise<void> {
    const src = thumbSource(view, ext);
    if (!src) return;
    const kind = `thumb-${view}`;
    if (!force && this.db.prepare('SELECT 1 FROM derived WHERE sha256 = ? AND kind = ?').get(sha, kind)) return;
    const key = `${sha}.${kind}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const job = this.thumbSlot(async () => {
      const out = this.thumbPath(sha, view);
      const record = (status: 'ok' | 'failed', error: string | null) =>
        this.db.prepare('INSERT OR REPLACE INTO derived (sha256, kind, status, error, made_at) VALUES (?,?,?,?,?)').run(sha, kind, status, error, this.now());
      try {
        let input = this.blobPath(sha);
        if (src.from === 'derived') {
          const dk = Library.derivedKind(view)!;
          const d = this.db.prepare('SELECT status, error FROM derived WHERE sha256 = ? AND kind = ?').get(sha, dk) as { status: string; error: string | null } | undefined;
          if (d?.status !== 'ok') throw new Error(`no converted file to draw from (${d?.error ?? 'not converted'})`);
          input = this.derivedPath(sha, dk);
        }
        const st = await stat(input);
        if (st.size > LIMITS.thumbBytes) throw new Error(`files over ${fmtBytes(LIMITS.thumbBytes)} get no thumbnail`);
        await this.thumbnail(input, `${out}.tmp`, src.kind, src.zUp);
        const made = (await stat(`${out}.tmp`)).size;
        if (!made) throw new Error('the thumbnailer wrote nothing');
        const had = statSync(out, { throwIfNoEntry: false })?.size ?? 0;
        const used = this.usedBytes().used - had + made;
        if (used > this.caps.totalBytes) throw new Error(`no thumbnail: it would take the Library over its ${fmtBytes(this.caps.totalBytes)} limit`);
        const free = await this.freeBytes();
        if (free - made < this.caps.minFreeBytes) throw new Error(`no thumbnail: it would leave less than ${fmtBytes(this.caps.minFreeBytes)} free on the disk`);
        await rename(`${out}.tmp`, out);
        record('ok', null);
      } catch (e) {
        await unlink(`${out}.tmp`).catch(() => {});
        const reason = String((e as Error)?.message ?? e).slice(0, 300) || 'thumbnail failed';
        record('failed', reason);
        this.log(`library: thumbnail failed for ${sha.slice(0, 12)} (${view}${ext ? ` ${ext}` : ''}): ${reason}`);
      }
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  /** The thumbnail file for a revision, made now if it never was (items saved before thumbnails existed). 404 with the reason otherwise. */
  async thumbFile(rev: Rev): Promise<string> {
    if (!thumbSource(rev.view, rev.ext)) throw new LibraryError(404, 'no_thumbnail', 'this kind of file has no thumbnail');
    const kind = `thumb-${rev.view}`;
    const row = () => this.db.prepare('SELECT status, error FROM derived WHERE sha256 = ? AND kind = ?').get(rev.sha256, kind) as { status: string; error: string | null } | undefined;
    let r = row();
    // Made on first request; remade if its file went missing behind the database's back.
    if (!r || (r.status === 'ok' && !statSync(this.thumbPath(rev.sha256, rev.view), { throwIfNoEntry: false }))) {
      await this.makeThumb(rev.sha256, rev.view, rev.ext, !!r);
      r = row();
    }
    if (r?.status !== 'ok') throw new LibraryError(404, 'no_thumbnail', r?.error ?? 'no thumbnail');
    return this.thumbPath(rev.sha256, rev.view);
  }

  async reconvert(itemId: string, revId?: string): Promise<Rev> {
    const r = this.pickRev(itemId, revId);
    if (!Library.derivedKind(r.view) && !thumbSource(r.view, r.ext)) throw inv('this file has nothing to convert');
    await this.derive(r.sha256, r.view, classify(r.filename).convert, true);
    await this.makeThumb(r.sha256, r.view, r.ext, true);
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
      for (const v of THUMB_VIEWS) await unlink(this.thumbPath(sha, v)).catch(() => {});
      this.db.prepare('DELETE FROM derived WHERE sha256 = ?').run(sha);
    }
    return { deleted };
  }

  /** What deleting the project `name` would remove (exact, case-sensitive match on the stored name): items, revisions, bytes of distinct files. */
  projectSummary(name: string): { items: number; revisions: number; bytes: number } {
    const items = this.db.prepare('SELECT id FROM items WHERE project = ?').all(name) as { id: string }[];
    const revs = this.db.prepare('SELECT COUNT(*) AS n FROM revs WHERE item_id IN (SELECT id FROM items WHERE project = ?)').get(name) as { n: number };
    const files = this.db.prepare('SELECT sha256, MAX(size) AS size FROM revs WHERE item_id IN (SELECT id FROM items WHERE project = ?) GROUP BY sha256').all(name) as { sha256: string; size: number }[];
    return { items: items.length, revisions: revs.n, bytes: files.reduce((a, f) => a + f.size, 0) };
  }
  /** Delete every item whose project is EXACTLY `name`, through the single-item path (files, shares, derived data go with it). Irreversible. */
  async removeProject(name: string): Promise<{ project: string; items: number; revisions: number; freed_bytes: number }> {
    if (typeof name !== 'string' || !name) throw inv('name the project');
    const ids = (this.db.prepare('SELECT id FROM items WHERE project = ?').all(name) as { id: string }[]).map((r) => r.id);
    if (!ids.length) throw notFound();
    const before = this.usedBytes().used;
    const revisions = this.projectSummary(name).revisions;
    for (const id of ids) await this.remove(id);
    return { project: name, items: ids.length, revisions, freed_bytes: Math.max(0, before - this.usedBytes().used) };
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

  private expiry(days: unknown): number | null {
    if (days === undefined || days === null || days === 0 || days === 'never' || days === '') return null;
    const d = Number(days);
    if (!(EXPIRY_DAYS as readonly number[]).includes(d)) throw inv(`expiry must be one of ${EXPIRY_DAYS.join(', ')} days, or never`);
    return this.now() + d * 86_400_000;
  }

  /** ONE open link to several files (docs/library.md "Bundle links"). Each entry is an item id, or {id, rev} to pin a revision;
   *  without `rev` the item's latest revision at this moment is pinned. */
  shareBundle(entries: unknown, opts: { days?: unknown; by?: string } = {}): Bundle {
    if (!Array.isArray(entries) || !entries.length) throw inv('pick at least one file');
    if (entries.length > BUNDLE_MAX_FILES) throw inv(`a link can hold at most ${BUNDLE_MAX_FILES} files`);
    const picked: Rev[] = [];
    for (const e of entries) {
      const id = typeof e === 'string' ? e : (e as { id?: unknown })?.id;
      const rev = typeof e === 'object' && e ? (e as { rev?: unknown }).rev : undefined;
      if (typeof id !== 'string' || !id) throw inv('each file needs an item id');
      if (picked.some((r) => r.item_id === id)) throw inv('the same item is listed twice');
      picked.push(this.pickRev(id, typeof rev === 'string' && rev ? rev : undefined));
    }
    const expires = this.expiry(opts.days);
    const token = randomBytes(24).toString('base64url');
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO bundles (token, created_at, expires_at, revoked_at, created_by) VALUES (?,?,?,NULL,?)')
        .run(token, this.now(), expires, (opts.by ?? 'unknown').slice(0, 80));
      picked.forEach((r, i) => this.db.prepare('INSERT INTO bundle_items (token, pos, item_id, rev_id) VALUES (?,?,?,?)').run(token, i, r.item_id, r.id));
    })();
    return this.bundleRow(token)!;
  }

  private bundleFiles(token: string): BundleFile[] {
    const rows = this.db.prepare('SELECT bi.pos, bi.item_id, bi.rev_id, i.title FROM bundle_items bi JOIN items i ON i.id = bi.item_id WHERE bi.token = ? ORDER BY bi.pos').all(token) as
      { pos: number; item_id: string; rev_id: string; title: string }[];
    const out: BundleFile[] = [];
    for (const r of rows) { const rev = this.getRev(r.rev_id); if (rev) out.push({ n: r.pos, item_id: r.item_id, title: r.title, rev }); }
    return out;
  }
  private bundleRow(token: string): Bundle | null {
    const b = this.db.prepare('SELECT * FROM bundles WHERE token = ?').get(token) as Omit<Bundle, 'files'> | undefined;
    return b ? { ...b, files: this.bundleFiles(token) } : null;
  }
  /** Every bundle link, newest first, with the files still in the Library (a deleted file drops out of its bundle). */
  bundles(): Bundle[] {
    return (this.db.prepare('SELECT token FROM bundles ORDER BY created_at DESC, rowid DESC').all() as { token: string }[]).map((r) => this.bundleRow(r.token)!);
  }

  /** Revoke a bundle link now. Null when `token` is not a bundle (the caller then tries a single-item share). */
  revokeBundle(token: string): Bundle | null {
    if (!this.db.prepare('SELECT 1 FROM bundles WHERE token = ?').get(token)) return null;
    this.db.prepare('UPDATE bundles SET revoked_at = ? WHERE token = ? AND revoked_at IS NULL').run(this.now(), token);
    return this.bundleRow(token);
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

  /** The public side of a bundle: a live bundle token -> its files. Same null for unknown, revoked, expired, or every file deleted. */
  openBundle(token: string, count = false): Bundle | null {
    if (!Library.TOKEN_RE.test(token)) return null;
    const b = this.db.prepare('SELECT * FROM bundles WHERE token = ?').get(token) as Omit<Bundle, 'files'> | undefined;
    if (!b || b.revoked_at !== null || (b.expires_at !== null && b.expires_at <= this.now())) return null;
    const files = this.bundleFiles(token);
    if (!files.length) return null;
    if (count) this.db.prepare('UPDATE bundles SET views = views + 1, last_view_at = ? WHERE token = ?').run(this.now(), token);
    return { ...b, files };
  }
}
