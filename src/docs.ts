/*
 * The Docs reader's store (docs/docs-reader.md): a read-only view of a few
 * configured directories, plus a "published" directory agents can write to
 * through POST /api/v1/docs.
 *
 *   id  = "<root>/<relative path>"      e.g. repo/map-review.md
 *
 * Every id a client sends goes through `resolve()`, the ONE place a path is
 * built from outside input: no traversal, no dotfiles, an extension allowlist,
 * a size limit, and a realpath check so a symlink inside a root cannot lead out
 * of it. Roots are server config (CASA_DOCS_DIR, CASA_DOCS_ROOTS), never client
 * input.
 */
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, posix, sep } from 'node:path';

export const TEXT_EXT = new Set(['.md', '.markdown', '.txt']);
export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};
export const LIMITS = { textBytes: 2 * 1024 * 1024, imageBytes: 8 * 1024 * 1024, publishBytes: 1024 * 1024, files: 1500, depth: 6, title: 200, source: 80 };

export interface DocsRoot { key: string; label: string; dir: string; published?: boolean }
export interface DocEntry { id: string; root: string; path: string; title: string; mtime: number; size: number; source?: string; published_at?: number }
export class DocsError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** "key=/dir;key2=/dir2" (also newline/comma separated). Bad entries are reported, not dropped silently. */
export function parseRoots(spec: string | undefined): { roots: DocsRoot[]; problems: string[] } {
  const roots: DocsRoot[] = []; const problems: string[] = [];
  for (const part of (spec ?? '').split(/[;\n]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([^=]+)=(.+)$/.exec(part);
    const key = (m?.[1] ?? '').trim().toLowerCase();
    const dir = (m?.[2] ?? '').trim();
    if (!m || !KEY_RE.test(key) || !dir.startsWith('/')) { problems.push(`CASA_DOCS_ROOTS: ignored ${JSON.stringify(part)} (want key=/absolute/dir)`); continue; }
    roots.push({ key, label: key, dir });
  }
  return { roots, problems };
}

const kindOf = (name: string): 'text' | 'image' | null => {
  const e = extname(name).toLowerCase();
  return TEXT_EXT.has(e) ? 'text' : e in IMAGE_TYPES ? 'image' : null;
};

export class Docs {
  readonly roots: DocsRoot[];
  readonly published: DocsRoot;
  constructor(opts: { repoDir: string; dataDir: string; extra?: DocsRoot[]; now?: () => number }) {
    this.published = { key: 'published', label: 'Published', dir: join(opts.dataDir, 'docs'), published: true };
    const taken = new Set(['repo', 'published']);
    const extra = (opts.extra ?? []).filter((r) => !taken.has(r.key) && taken.add(r.key));
    this.roots = [{ key: 'repo', label: 'Casa docs', dir: opts.repoDir }, this.published, ...extra];
    this.now = opts.now ?? Date.now;
  }
  private now: () => number;

  /** id -> {absolute real path, kind, root}. Throws DocsError (404 for anything unusable, so probing learns nothing). */
  async resolve(id: unknown): Promise<{ abs: string; kind: 'text' | 'image'; root: DocsRoot; rel: string; size: number; mtime: number }> {
    const bad = () => new DocsError(404, 'not_found', 'no such document');
    if (typeof id !== 'string' || id.length === 0 || id.length > 400 || /[\0\\]/.test(id) || /[\u0000-\u001f]/.test(id)) throw bad();
    const i = id.indexOf('/');
    if (i < 1) throw bad();
    const root = this.roots.find((r) => r.key === id.slice(0, i));
    const rel = id.slice(i + 1);
    if (!root) throw bad();
    const segs = rel.split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.'))) throw bad();
    const kind = kindOf(rel);
    if (!kind) throw bad();
    let realRoot: string; let abs: string;
    try {
      realRoot = await realpath(root.dir);
      abs = await realpath(join(realRoot, ...segs));
    } catch { throw bad(); }
    if (abs !== realRoot && !abs.startsWith(realRoot + sep)) throw bad();
    // Sidecar metadata of the published root is not a document, and the
    // realpath may have landed on another extension through a symlink.
    if (!kindOf(abs)) throw bad();
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw bad();
    const cap = kind === 'text' ? LIMITS.textBytes : LIMITS.imageBytes;
    if (st.size > cap) throw new DocsError(413, 'too_large', `document is larger than ${Math.round(cap / 1048576)} MB`);
    return { abs, kind, root, rel, size: st.size, mtime: st.mtimeMs };
  }

  async read(id: string): Promise<DocEntry & { text: string }> {
    const r = await this.resolve(id);
    if (r.kind !== 'text') throw new DocsError(404, 'not_found', 'not a text document');
    const text = await readFile(r.abs, 'utf8');
    const meta = r.root.published ? await this.meta(r.abs) : null;
    return { id, root: r.root.key, path: r.rel, title: meta?.title ?? titleOf(text, r.rel), mtime: r.mtime, size: r.size,
      ...(meta ? { source: meta.source, published_at: meta.published_at } : {}), text };
  }

  async readImage(id: string): Promise<{ data: Buffer; type: string }> {
    const r = await this.resolve(id);
    if (r.kind !== 'image') throw new DocsError(404, 'not_found', 'not an image');
    return { data: await readFile(r.abs), type: IMAGE_TYPES[extname(r.abs).toLowerCase()] ?? 'application/octet-stream' };
  }

  private async meta(abs: string): Promise<{ title: string; source: string; published_at: number } | null> {
    try {
      const j = JSON.parse(await readFile(abs.replace(/\.[^.]+$/, '.json'), 'utf8'));
      return { title: String(j.title ?? ''), source: String(j.source ?? ''), published_at: Number(j.published_at) || 0 };
    } catch { return null; }
  }

  /** Every readable text doc in every root, newest first. A missing root is skipped (and reported in `problems`). */
  async list(): Promise<{ docs: DocEntry[]; roots: { key: string; label: string; ok: boolean }[]; truncated: boolean }> {
    const docs: DocEntry[] = []; const roots: { key: string; label: string; ok: boolean }[] = [];
    let budget = LIMITS.files;
    for (const root of this.roots) {
      let real: string;
      try { real = await realpath(root.dir); } catch { roots.push({ key: root.key, label: root.label, ok: root.published === true }); continue; }
      roots.push({ key: root.key, label: root.label, ok: true });
      const walk = async (rel: string, depth: number): Promise<void> => {
        if (depth > LIMITS.depth) return;
        let ents;
        try { ents = await readdir(join(real, rel), { withFileTypes: true }); } catch { return; }
        for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) { await walk(r, depth + 1); continue; }
          if (budget <= 0) return;
          if (kindOf(e.name) !== 'text') continue;
          let r2;
          try { r2 = await this.resolve(`${root.key}/${r}`); } catch { continue; }   // symlinks out, too big, …
          budget--;
          const meta = root.published ? await this.meta(r2.abs) : null;
          docs.push({ id: `${root.key}/${r}`, root: root.key, path: r, mtime: r2.mtime, size: r2.size,
            title: meta?.title || await titleFromFile(r2.abs, r),
            ...(meta ? { source: meta.source, published_at: meta.published_at } : {}) });
        }
      };
      await walk('', 0);
    }
    docs.sort((a, b) => (b.published_at ?? b.mtime) - (a.published_at ?? a.mtime));
    return { docs, roots, truncated: budget <= 0 };
  }

  /** Store a document for Devon to read. `name` republishes (replaces) the same doc. */
  async publish(b: { title?: unknown; text?: unknown; source?: unknown; name?: unknown }): Promise<{ id: string; path: string; created: boolean }> {
    const inv = (m: string) => new DocsError(400, 'invalid', m);
    if (typeof b.text !== 'string' || b.text.trim() === '') throw inv('text is required');
    if (Buffer.byteLength(b.text) > LIMITS.publishBytes) throw new DocsError(413, 'too_large', `text is larger than ${LIMITS.publishBytes / 1024} KB`);
    const title = (typeof b.title === 'string' ? b.title.trim() : '') || titleOf(b.text, '') || 'Untitled';
    if (title.length > LIMITS.title) throw inv(`title is longer than ${LIMITS.title} characters`);
    const source = typeof b.source === 'string' ? b.source.trim() : '';
    if (source.length > LIMITS.source) throw inv(`source is longer than ${LIMITS.source} characters`);
    let name: string;
    if (b.name !== undefined && b.name !== null && b.name !== '') {
      if (typeof b.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(b.name) || b.name.includes('..')) throw inv('name must be letters, digits, dot, dash or underscore');
      name = b.name.replace(/\.(md|markdown|txt)$/i, '');
    } else {
      const d = new Date(this.now()).toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'doc';
      name = `${d}-${slug}-${createHash('sha1').update(b.text).digest('hex').slice(0, 6)}`;
    }
    await mkdir(this.published.dir, { recursive: true });
    const file = join(this.published.dir, `${name}.md`);
    const created = !(await stat(file).catch(() => null));
    // Text first, metadata second, each by rename: a reader never sees half a file.
    await atomic(file, b.text);
    await atomic(join(this.published.dir, `${name}.json`), JSON.stringify({ title, source, published_at: this.now() }));
    return { id: `published/${name}.md`, path: `${name}.md`, created };
  }
}

async function atomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, { mode: 0o640 });
  await rename(tmp, file);
}

/** First `# heading`, else the file name. */
export function titleOf(text: string, rel: string): string {
  const m = /^\s{0,3}#{1,2}[ \t]+(.+?)[ \t#]*$/m.exec(text.slice(0, 4096));
  if (m?.[1]) return m[1].replace(/[`*_]/g, '').trim().slice(0, 200);
  return rel ? basename(rel).replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ') : '';
}
async function titleFromFile(abs: string, rel: string): Promise<string> {
  const fh = await open(abs, 'r').catch(() => null);
  if (!fh) return basename(rel);
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, 4096, 0);
    return titleOf(buf.toString('utf8', 0, bytesRead), rel);
  } finally { await fh.close(); }
}

export { posix };
