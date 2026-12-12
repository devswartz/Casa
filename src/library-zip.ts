/*
 * A streamed ZIP for a bundle share (docs/library.md "Bundle links"): STORED (no compression; most Library
 * files are already compressed, and speed and memory matter more), each entry's size known up front from the
 * database, CRC and sizes written in a data descriptor after the bytes. Because every size is known the total
 * length is exact (`zipLength`), so the response carries a real Content-Length and a download cut short is
 * detected by the client, never silently truncated. No ZIP64: the caller keeps the total far below 4 GB
 * (`zipMaxBytes`) and refuses above it.
 */
import { createReadStream } from 'node:fs';
import { crc32 } from 'node:zlib';
import { Readable } from 'node:stream';

export interface ZipEntry { name: string; path: string; size: number; mtime: number }

/** Total bytes allowed in one zip. Env CASA_LIBRARY_ZIP_MAX_BYTES; default 1 GB (hard ceiling 3.5 GB: no ZIP64). */
export function zipMaxBytes(): number {
  const n = Number(process.env.CASA_LIBRARY_ZIP_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 3.5 * 1073741824) : 1073741824;
}

/** Safe, unique entry names: no folders, no control characters; duplicates become "name (2).ext". */
export function zipNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((raw) => {
    const base = raw.replace(/[\\/\x00-\x1f]/g, '_').replace(/^\.+/, '_').trim().slice(0, 200) || 'file';
    const dot = base.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ''];
    let n = 1; let out = base;
    while (seen.has(out.toLowerCase())) out = `${stem} (${++n})${ext}`;
    seen.add(out.toLowerCase());
    return out;
  });
}

const nameLen = (e: ZipEntry) => Buffer.byteLength(e.name, 'utf8');
export function zipLength(entries: ZipEntry[]): number {
  let n = 22;
  for (const e of entries) n += 30 + nameLen(e) + e.size + 16 + 46 + nameLen(e);
  return n;
}

function dosTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

/** The zip as a stream. A file that no longer matches its recorded size errors the stream (the client sees a broken download). */
export function zipStream(entries: ZipEntry[]): Readable {
  async function* gen(): AsyncGenerator<Buffer> {
    const central: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
      const name = Buffer.from(e.name, 'utf8');
      const { time, date } = dosTime(e.mtime);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0808, 6); // bit 3 data descriptor, bit 11 UTF-8
      lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt16LE(name.length, 26);
      yield lh; yield name;
      let crc = 0; let got = 0;
      for await (const chunk of createReadStream(e.path) as AsyncIterable<Buffer>) { crc = crc32(chunk, crc); got += chunk.length; yield chunk; }
      if (got !== e.size) throw new Error(`${e.name} changed on disk while zipping (${got} of ${e.size} bytes)`);
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4); dd.writeUInt32LE(e.size, 8); dd.writeUInt32LE(e.size, 12);
      yield dd;
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0808, 8);
      ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc >>> 0, 16); ch.writeUInt32LE(e.size, 20); ch.writeUInt32LE(e.size, 24);
      ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
      central.push(ch, name);
      offset += 30 + name.length + e.size + 16;
    }
    let cdSize = 0; for (const b of central) cdSize += b.length;
    for (const b of central) yield b;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16);
    yield end;
  }
  return Readable.from(gen(), { objectMode: false });
}
