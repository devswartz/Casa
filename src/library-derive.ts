/*
 * What the Library can tell about a file by LOOKING at it (docs/library.md "Audio, video, text, archives"):
 *   sniff(head)      the first bytes of a file with no (or an unknown) extension -> its type
 *   listArchive(p)   the names and sizes inside a zip / tar / tar.gz, WITHOUT extracting anything:
 *                    a zip's central directory is read, a tar is walked header by header and its data skipped.
 *                    Nothing is written to disk, so there is no zip-slip; names are returned as text only.
 * Pure Node (zlib), no dependency, no child process.
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import type { Readable } from 'node:stream';

export type SniffKind = { category: 'audio' | 'video' | 'text' | 'archive'; view: 'audio' | 'video' | 'text' | 'archive'; mime: string };

/** True when the bytes look like text: valid UTF-8, no NUL, almost no control characters. */
export function looksLikeText(b: Buffer): boolean {
  if (!b.length) return false;
  if (b.includes(0)) return false;
  let bad = 0;
  for (const c of b) if (c < 9 || (c > 13 && c < 32 && c !== 27)) bad++;
  if (bad > b.length * 0.01) return false;
  // A UTF-8 sequence cut off by the end of the sample is fine; anything else invalid is not text.
  const s = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(0, b.length - 3));
  return !s.includes('�');
}

export function sniff(b: Buffer): SniffKind | null {
  const a = (o: number, s: string) => b.length >= o + s.length && b.toString('latin1', o, o + s.length) === s;
  const A = (m: string): SniffKind => ({ category: 'audio', view: 'audio', mime: m });
  const V = (m: string): SniffKind => ({ category: 'video', view: 'video', mime: m });
  if (a(0, 'RIFF') && a(8, 'WAVE')) return A('audio/wav');
  if (a(0, 'RIFF') && a(8, 'AVI ')) return V('video/x-msvideo');
  if (a(0, 'ID3') || (b.length > 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x06) !== 0)) return A('audio/mpeg');
  if (a(0, 'OggS')) return A('audio/ogg');
  if (a(0, 'fLaC')) return A('audio/flac');
  if (a(4, 'ftyp')) {
    const brand = b.toString('latin1', 8, 12);
    if (brand === 'M4A ' || brand === 'M4B ') return A('audio/mp4');
    if (brand === 'qt  ') return V('video/quicktime');
    return V('video/mp4');
  }
  if (b.length > 3 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return V('video/webm');
  if (a(0, 'PK\x03\x04') || a(0, 'PK\x05\x06')) return { category: 'archive', view: 'archive', mime: 'application/zip' };
  if (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b) return { category: 'archive', view: 'archive', mime: 'application/gzip' };
  if (a(257, 'ustar')) return { category: 'archive', view: 'archive', mime: 'application/x-tar' };
  if (looksLikeText(b)) return { category: 'text', view: 'text', mime: 'text/plain' };
  return null;
}
export async function sniffFile(path: string): Promise<SniffKind | null> {
  const f = await open(path, 'r').catch(() => null);
  if (!f) return null;
  try { const buf = Buffer.alloc(4096); const { bytesRead } = await f.read(buf, 0, 4096, 0); return sniff(buf.subarray(0, bytesRead)); } finally { await f.close(); }
}

// ------------------------------------------------------------- archives ---

export interface ArchiveEntry { name: string; size: number; dir: boolean; exec?: boolean }
export interface ArchiveListing {
  format: 'zip' | 'tar' | 'tar.gz';
  /** Entries listed (capped), the real count seen, and whether the walk stopped early. */
  entries: ArchiveEntry[]; total: number; truncated: boolean; total_size: number;
  /** Why it is a program rather than something to read ("binary build"), or null. */
  binary: string | null;
}
export const ARCHIVE_LIMITS = { listed: 2000, walked: 200_000, cdBytes: 32 * 1048576, inflateBytes: 4 * 1073741824, ms: 30_000 };

const BIN_EXT = /\.(exe|dll|so|dylib|msi|app|apk|dmg|appimage|x86_64|x86|arm64|bin|elf|pck|o|a|sys|ocx|jar|deb|rpm)$/i;
const BIN_DIR = /\.app\//i;
/** A name that is a compiled program or its libraries (a "build"). */
export const isBinaryName = (n: string): boolean => BIN_EXT.test(n) || BIN_DIR.test(n) || /(^|\/)[^/.]+\.(so|dll)\.[\d.]+$/i.test(n);
export const BINARY_MSG = 'This is a binary build (programs and libraries). It cannot be previewed or run here; the listing shows what is inside. Download it to use it.';

function fin(format: ArchiveListing['format'], all: ArchiveEntry[], total: number, truncated: boolean, totalSize: number): ArchiveListing {
  const hit = all.find((e) => !e.dir && (isBinaryName(e.name) || (e.exec && e.size > 262144 && !/\.(sh|py|pl|rb|js|bat|cmd|ps1|txt|md)$/i.test(e.name))));
  return { format, entries: all.slice(0, ARCHIVE_LIMITS.listed), total, truncated: truncated || all.length > ARCHIVE_LIMITS.listed, total_size: totalSize, binary: hit ? BINARY_MSG : null };
}
const cleanName = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 500);

async function listZip(path: string): Promise<ArchiveListing> {
  const f = await open(path, 'r');
  try {
    const size = (await f.stat()).size;
    const tailLen = Math.min(size, 65557 + 20 + 56);
    const tail = Buffer.alloc(tailLen);
    await f.read(tail, 0, tailLen, size - tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('not a readable zip (no end-of-archive record)');
    let count = tail.readUInt16LE(e + 10); let cdSize = tail.readUInt32LE(e + 12); let cdOff = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {   // zip64
      const loc = e - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error('zip64 archive without its locator');
      const z64 = Number(tail.readBigUInt64LE(loc + 8));
      const h = Buffer.alloc(56); await f.read(h, 0, 56, z64);
      if (h.readUInt32LE(0) !== 0x06064b50) throw new Error('bad zip64 end record');
      count = Number(h.readBigUInt64LE(32)); cdSize = Number(h.readBigUInt64LE(40)); cdOff = Number(h.readBigUInt64LE(48));
    }
    if (cdSize > ARCHIVE_LIMITS.cdBytes) throw new Error(`the zip's directory is ${cdSize} bytes, too large to list`);
    if (cdOff + cdSize > size) throw new Error('the zip is damaged (its directory runs past the end)');
    const cd = Buffer.alloc(cdSize); await f.read(cd, 0, cdSize, cdOff);
    const out: ArchiveEntry[] = []; let p = 0; let total = 0; let sum = 0; let truncated = false;
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
      if (total >= ARCHIVE_LIMITS.walked) { truncated = true; break; }
      const made = cd.readUInt16LE(p + 4); const flags = cd.readUInt16LE(p + 8);
      let usize = cd.readUInt32LE(p + 24); const csize = cd.readUInt32LE(p + 20);
      const nl = cd.readUInt16LE(p + 28); const xl = cd.readUInt16LE(p + 30); const cl = cd.readUInt16LE(p + 32);
      const attr = cd.readUInt32LE(p + 38);
      const raw = cd.subarray(p + 46, p + 46 + nl);
      const name = cleanName(raw.toString(flags & 0x800 ? 'utf8' : 'latin1'));
      if (usize === 0xffffffff || csize === 0xffffffff) {
        let x = p + 46 + nl; const end = x + xl;
        while (x + 4 <= end) {
          const id = cd.readUInt16LE(x); const len = cd.readUInt16LE(x + 2);
          if (id === 1 && len >= 8) { usize = Number(cd.readBigUInt64LE(x + 4)); break; }
          x += 4 + len;
        }
      }
      const mode = made >> 8 === 3 ? attr >>> 16 : 0;
      const dir = name.endsWith('/');
      total++; sum += dir ? 0 : usize;
      if (out.length < ARCHIVE_LIMITS.listed + 1) out.push({ name, size: dir ? 0 : usize, dir, ...(mode & 0o111 ? { exec: true } : {}) });
      p += 46 + nl + xl + cl;
    }
    if (total === 0 && count > 0) throw new Error('the zip is damaged (its directory is unreadable)');
    return fin('zip', out, total, truncated, sum);
  } finally { await f.close(); }
}

/** A pull reader over a stream: read(n) exactly n bytes (or fewer at the end), skip(n). */
class Puller {
  private it: AsyncIterator<Buffer>; private buf: Buffer = Buffer.alloc(0); done = false; pulled = 0;
  constructor(s: Readable) { this.it = s[Symbol.asyncIterator]() as AsyncIterator<Buffer>; }
  private async more(): Promise<boolean> {
    if (this.done) return false;
    const r = await this.it.next();
    if (r.done) { this.done = true; return false; }
    this.pulled += r.value.length;
    if (this.pulled > ARCHIVE_LIMITS.inflateBytes) throw new Error('the archive expands past the size this listing will walk');
    this.buf = this.buf.length ? Buffer.concat([this.buf, r.value]) : r.value; return true;
  }
  async read(n: number): Promise<Buffer> { while (this.buf.length < n && await this.more()); const o = this.buf.subarray(0, n); this.buf = this.buf.subarray(o.length); return o; }
  async skip(n: number): Promise<void> {
    while (n > 0) { if (!this.buf.length && !await this.more()) return; const k = Math.min(n, this.buf.length); this.buf = this.buf.subarray(k); n -= k; }
  }
}
const oct = (b: Buffer): number => {
  if (b[0]! & 0x80) { let v = 0; for (let i = 1; i < b.length; i++) v = v * 256 + b[i]!; return v; }   // GNU base-256
  const s = b.toString('latin1').replace(/\0.*$/s, '').trim(); return s ? parseInt(s, 8) : 0;
};
const str = (b: Buffer) => b.toString('utf8').replace(/\0.*$/s, '');

async function listTar(path: string, gz: boolean): Promise<ArchiveListing> {
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), ARCHIVE_LIMITS.ms);
  const raw = createReadStream(path, { signal: ac.signal });
  const stream: Readable = gz ? raw.pipe(createGunzip()) : raw;
  raw.on('error', (e) => stream.destroy(e));
  const pr = new Puller(stream);
  const out: ArchiveEntry[] = []; let total = 0; let sum = 0; let truncated = false; let longName: string | null = null; let paxPath: string | null = null; let paxSize: number | null = null;
  try {
    for (;;) {
      const h = await pr.read(512);
      if (h.length < 512 || h.every((x) => x === 0)) break;
      if (total === 0 && !longName && !paxPath) {
        const chk = oct(h.subarray(148, 156)); let s = 0; for (let i = 0; i < 512; i++) s += i >= 148 && i < 156 ? 32 : h[i]!;
        if (s !== chk) throw new Error('not a readable tar archive (bad header)');
      }
      const type = String.fromCharCode(h[156]!);
      let size = oct(h.subarray(124, 136));
      const padded = Math.ceil(size / 512) * 512;
      if (type === 'L' || type === 'x' || type === 'g') {
        if (size > 1048576) throw new Error('a tar header record is too large');
        const data = (await pr.read(padded)).subarray(0, size);
        if (type === 'L') longName = str(data);
        else if (type === 'x') {
          const t = data.toString('utf8');
          for (const m of t.matchAll(/(\d+) (path|size)=([^\n]*)\n/g)) { if (m[2] === 'path') paxPath = m[3]!; else paxSize = Number(m[3]); }
        }
        continue;
      }
      if (paxSize !== null) size = paxSize;
      let name = longName ?? paxPath ?? ((a77) => (a77 ? `${a77}/` : '') + str(h.subarray(0, 100)))(h.toString('latin1', 257, 262) === 'ustar' ? str(h.subarray(345, 500)) : '');
      longName = paxPath = null; paxSize = null;
      name = cleanName(name);
      const dir = type === '5' || name.endsWith('/');
      const file = type === '0' || type === '\0' || type === '7';
      const mode = oct(h.subarray(100, 108));
      total++; if (file) sum += size;
      if (out.length < ARCHIVE_LIMITS.listed + 1) out.push({ name, size: file ? size : 0, dir, ...(file && mode & 0o111 ? { exec: true } : {}) });
      if (total >= ARCHIVE_LIMITS.walked) { truncated = true; break; }
      await pr.skip(Math.ceil((file ? size : 0) / 512) * 512);
    }
  } catch (e) {
    if ((e as { name?: string }).name === 'AbortError' || ac.signal.aborted) { truncated = true; if (!total) throw new Error('listing took too long'); }
    else if (!out.length) throw e;
    else truncated = true;   // gzip/tar cut off partway: show what was read, and say so
  } finally { clearTimeout(timer); stream.destroy(); raw.destroy(); }
  return fin(gz ? 'tar.gz' : 'tar', out, total, truncated, sum);
}

/** List an archive by what it is (its first bytes), not by its extension. Throws an Error with a readable reason. */
export async function listArchive(path: string): Promise<ArchiveListing> {
  const f = await open(path, 'r');
  let head: Buffer;
  try { head = Buffer.alloc(512); const { bytesRead } = await f.read(head, 0, 512, 0); head = head.subarray(0, bytesRead); } finally { await f.close(); }
  if (head.toString('latin1', 0, 2) === 'PK') return listZip(path);
  if (head[0] === 0x1f && head[1] === 0x8b) return listTar(path, true);
  if (head.length >= 512) return listTar(path, false);
  throw new Error('this is not a zip or tar archive this page can list');
}
