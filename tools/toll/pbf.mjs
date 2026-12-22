/*
 * A small OpenStreetMap PBF reader: just enough protobuf for the toll-route
 * build (docs/toll-route.md), so the build needs no extra packages or tools.
 * Files are in the usual order (nodes, then ways, then relations), as Geofabrik
 * publishes them; the header's "Sort.Type_then_ID" is checked.
 */
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

class R {
  constructor(b, p = 0, e = b.length) { this.b = b; this.p = p; this.e = e; }
  v() { // unsigned varint as a double (ids stay below 2^53)
    const b = this.b; let c = b[this.p++], r = c & 127;
    if (c < 128) return r;
    c = b[this.p++]; r += (c & 127) * 128; if (c < 128) return r;
    c = b[this.p++]; r += (c & 127) * 16384; if (c < 128) return r;
    c = b[this.p++]; r += (c & 127) * 2097152; if (c < 128) return r;
    let m = 268435456;
    do { c = b[this.p++]; r += (c & 127) * m; m *= 128; } while (c >= 128);
    return r;
  }
  s() { const n = this.v(); return n % 2 ? -(n + 1) / 2 : n / 2; }
  sub() { const n = this.v(); const r = new R(this.b, this.p, this.p + n); this.p += n; return r; }
  bytes() { const n = this.v(); const r = this.b.subarray(this.p, this.p + n); this.p += n; return r; }
  skip(w) { if (w === 0) this.v(); else if (w === 1) this.p += 8; else if (w === 2) { const n = this.v(); this.p += n; } else if (w === 5) this.p += 4; else throw new Error(`bad wire type ${w}`); }
  /** cb(field, wire) returns true when it consumed the value. */
  each(cb) { while (this.p < this.e) { const t = this.v(); if (!cb(t >>> 3, t & 7)) this.skip(t & 7); } }
}
const packed = (r, signed) => { const o = []; while (r.p < r.e) o.push(signed ? r.s() : r.v()); return o; };

export class PbfFile {
  constructor(path) {
    this.fd = openSync(path, 'r');
    const size = fstatSync(this.fd).size;
    this.blobs = [];
    let p = 0; const four = Buffer.alloc(4);
    while (p < size) {
      readSync(this.fd, four, 0, 4, p);
      const n = four.readUInt32BE(0), h = Buffer.alloc(n);
      readSync(this.fd, h, 0, n, p + 4);
      let type = '', len = 0;
      const r = new R(h);
      r.each((f) => (f === 1 ? (type = r.bytes().toString(), true) : f === 3 ? (len = r.v(), true) : false));
      this.blobs.push({ type, at: p + 4 + n, len });
      p += 4 + n + len;
    }
    const head = this.raw(this.blobs[0]); let sorted = false;
    const r = new R(head);
    r.each((f) => (f === 4 || f === 5 ? (sorted ||= r.bytes().toString() === 'Sort.Type_then_ID', true) : false));
    if (!sorted) throw new Error(`${path}: not sorted by type then id`);
    this.data = this.blobs.filter((b) => b.type === 'OSMData');
    // Binary search for the first block that is not only nodes.
    let lo = 0, hi = this.data.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.kind(m) === 1) lo = m + 1; else hi = m; }
    this.firstWay = lo;
  }
  close() { closeSync(this.fd); }
  raw(b) {
    const c = Buffer.allocUnsafe(b.len);
    readSync(this.fd, c, 0, b.len, b.at);
    let out = null; const r = new R(c);
    r.each((f) => (f === 1 ? (out = r.bytes(), true) : f === 3 ? (out = inflateSync(r.bytes()), true) : false));
    if (!out) throw new Error('unsupported blob compression');
    return out;
  }
  /** 1 = nodes, 3 = ways, 4 = relations (the first group's kind). */
  kind(i) {
    let k = 0; const r = new R(this.raw(this.data[i]));
    r.each((f) => { if (f !== 2 || k) return false; const g = r.sub(); g.each((gf) => { k ||= gf <= 2 ? 1 : gf; return false; }); return true; });
    return k;
  }
  block(i) {
    const r = new R(this.raw(this.data[i])); const st = []; const groups = [];
    let gran = 100, lat0 = 0, lon0 = 0;
    r.each((f) => {
      if (f === 1) { const s = r.sub(); s.each(() => { st.push(s.bytes()); return true; }); return true; }
      if (f === 2) { groups.push(r.sub()); return true; }
      if (f === 17) { gran = r.v(); return true; }
      if (f === 19) { lat0 = r.v(); return true; }
      if (f === 20) { lon0 = r.v(); return true; }
      return false;
    });
    const cache = new Array(st.length);
    return { groups, gran, lat0, lon0, str: (n) => (cache[n] ??= st[n].toString('utf8')) };
  }
  /** onNode(id, lat, lon, tags|null) for each node in data blocks [from, to). */
  nodes(from, to, onNode) {
    for (let i = from; i < to; i++) {
      const B = this.block(i), k = B.gran * 1e-9;
      for (const g of B.groups) g.each((f) => {
        if (f !== 2) { if (f === 1) throw new Error('plain nodes are not supported'); return false; }
        const d = g.sub(); let ids, la, lo, kv = null;
        d.each((df) => (df === 1 ? (ids = d.sub(), true) : df === 8 ? (la = d.sub(), true) : df === 9 ? (lo = d.sub(), true) : df === 10 ? (kv = d.sub(), true) : false));
        let id = 0, y = 0, x = 0;
        while (ids.p < ids.e) {
          id += ids.s(); y += la.s(); x += lo.s();
          let tags = null;
          if (kv && kv.p < kv.e) for (let a = kv.v(); a !== 0; a = kv.v()) (tags ??= {})[B.str(a)] = B.str(kv.v());
          onNode(id, B.lat0 * 1e-9 + y * k, B.lon0 * 1e-9 + x * k, tags);
        }
        return true;
      });
    }
  }
  /** onWay(id, tags, refs()) and onRel(id, tags, members()) from the way blocks on. */
  rest(onWay, onRel) {
    for (let i = this.firstWay; i < this.data.length; i++) {
      const B = this.block(i);
      for (const g of B.groups) g.each((f) => {
        if (f !== 3 && f !== 4) return false;
        const w = g.sub(); let id = 0, ks = [], vs = [], c8 = null, c9 = null, c10 = null;
        w.each((wf) => {
          if (wf === 1) { id = w.v(); return true; }
          if (wf === 2) { ks = packed(w.sub()); return true; }
          if (wf === 3) { vs = packed(w.sub()); return true; }
          if (wf === 8) { c8 = w.sub(); return true; }
          if (wf === 9) { c9 = w.sub(); return true; }
          if (wf === 10) { c10 = w.sub(); return true; }
          return false;
        });
        const tags = {}; for (let j = 0; j < ks.length; j++) tags[B.str(ks[j])] = B.str(vs[j]);
        if (f === 3) onWay(id, tags, () => { const d = packed(c8, true); for (let j = 1; j < d.length; j++) d[j] += d[j - 1]; return d; });
        else onRel(id, tags, () => {
          const roles = packed(c8), ids = packed(c9, true), types = packed(c10);
          for (let j = 1; j < ids.length; j++) ids[j] += ids[j - 1];
          return ids.map((ref, j) => ({ ref, role: B.str(roles[j]), type: types[j] }));
        });
        return true;
      });
    }
  }
}
