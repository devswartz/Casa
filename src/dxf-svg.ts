// dxf-svg: a small, dependency-free ASCII DXF -> static SVG converter.
// Reads TABLES/LAYER (colours), BLOCKS and ENTITIES; draws LINE, LWPOLYLINE,
// POLYLINE, CIRCLE, ARC, ELLIPSE, SPLINE (approximate), POINT, TEXT, MTEXT and
// INSERT/DIMENSION (block references, nested up to depth 8). Curves other than
// untransformed circles are sampled to polylines. The output only ever contains
// svg/g/rect/line/polyline/circle/text elements with numbers formatted here and
// XML-escaped text, so it is safe to inline. DXF's Y axis points up, so the
// drawing sits in a scale(1,-1) group and each text element is flipped back.

type Pair = [number, string];
type Ent = { type: string; p: Pair[]; verts?: Ent[] };
type Block = { bx: number; by: number; ents: Ent[] };
type M = [number, number, number, number, number, number]; // x'=a x+c y+e, y'=b x+d y+f
type Pt = [number, number];
export type DxfSvgResult = {
  svg: string; entities: number; skipped: Record<string, number>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
};

const ID: M = [1, 0, 0, 1, 0, 0];
const PALETTE: Record<number, string> = { 1: '#d00000', 2: '#b8a000', 3: '#008000', 4: '#008b8b', 5: '#0000d0', 6: '#c000c0' };
const STEP = Math.PI / 32;

const mul = (m: M, n: M): M => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const ap = (m: M, [x, y]: Pt): Pt => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const fmt = (n: number) => String(Number(n.toFixed(4)) || 0);
const esc = (s: string) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/g, '')
  .replace(/[&<>"']/g, (c) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' } as Record<string, string>)[c]};`);

function get(e: Ent, code: number, def = 0): number {
  const v = e.p.find((q) => q[0] === code);
  return v ? parseFloat(v[1]) : def;
}
const str = (e: Ent, code: number) => e.p.find((q) => q[0] === code)?.[1] ?? '';
function pts(e: Ent, xc: number): Pt[] {
  const xs = e.p.filter((q) => q[0] === xc).map((q) => parseFloat(q[1]));
  const ys = e.p.filter((q) => q[0] === xc + 10).map((q) => parseFloat(q[1]));
  return xs.map((x, i) => [x, ys[i] ?? NaN]);
}

function arc(cx: number, cy: number, r: number, a0: number, sweep: number): Pt[] {
  const n = Math.max(2, Math.ceil(Math.abs(sweep) / STEP));
  return Array.from({ length: n + 1 }, (_, i) => {
    const a = a0 + (sweep * i) / n;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as Pt;
  });
}

// Vertices with bulges (bulge = tan(sweep/4), applies to the segment leaving that vertex).
function bulged(v: { pt: Pt; b: number }[], closed: boolean): Pt[] {
  const out: Pt[] = [];
  const n = v.length;
  for (let i = 0; i < n; i++) {
    const cur = v[i]!;
    out.push(cur.pt);
    if (i === n - 1 && !closed) break;
    const nx = v[(i + 1) % n]!.pt;
    if (cur.b === 0) continue;
    const [x1, y1] = cur.pt, dx = nx[0] - x1, dy = nx[1] - y1, k = (1 - cur.b * cur.b) / (4 * cur.b);
    const cx = (x1 + nx[0]) / 2 - dy * k, cy = (y1 + nx[1]) / 2 + dx * k;
    const pa = arc(cx, cy, Math.hypot(x1 - cx, y1 - cy), Math.atan2(y1 - cy, x1 - cx), 4 * Math.atan(cur.b));
    out.push(...pa.slice(1, -1));
  }
  if (closed && n > 0) out.push(v[0]!.pt);
  return out;
}

function mtextClean(s: string): string {
  return s.replace(/\\U\+([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\\/g, '\u0000').replace(/\\[Pp]/g, '\n').replace(/\\S([^;]*?)[\^#/]([^;]*);/g, '$1/$2')
    .replace(/\\[fFHhCcTtQqWwAap][^;]*;/g, '').replace(/\\[LlOoKkXx]/g, '').replace(/\\~/g, ' ')
    .replace(/\\\{/g, '\u0001').replace(/\\\}/g, '\u0002').replace(/[{}]/g, '')
    .replace(/\u0001/g, '{').replace(/\u0002/g, '}').replace(/\u0000/g, '\\');
}
const textClean = (s: string) => s.replace(/%%[cC]/g, '⌀').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoO]/g, '');

export function dxfToSvg(text: string, opts: { maxEntities?: number } = {}): DxfSvgResult {
  if (text.startsWith('AutoCAD Binary DXF')) throw new Error('binary DXF is not supported');
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const pairs: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const c = parseInt(lines[i]!.trim(), 10);
    if (Number.isNaN(c)) throw new Error(`malformed DXF at line ${i + 1}`);
    pairs.push([c, lines[i + 1]!.trim()]);
  }

  // Split into sections of entity-like records (each starts at a code-0 pair).
  const sections: Record<string, Ent[]> = {};
  let cur: Ent[] | null = null;
  for (let i = 0; i < pairs.length; i++) {
    const [c, v] = pairs[i]!;
    if (c === 0 && v === 'SECTION') { cur = sections[pairs[i + 1]?.[1] ?? ''] = []; i++; continue; }
    if (c === 0 && v === 'ENDSEC') { cur = null; continue; }
    if (!cur) continue;
    if (c === 0) cur.push({ type: v, p: [] });
    else cur[cur.length - 1]?.p.push([c, v]);
  }

  // Fold POLYLINE/VERTEX/SEQEND into one record.
  const fold = (list: Ent[]) => {
    const out: Ent[] = [];
    for (const e of list) {
      const last = out[out.length - 1];
      if (e.type === 'VERTEX' && last?.verts) last.verts.push(e);
      else if (e.type === 'SEQEND' && last?.verts) continue;
      else out.push(e.type === 'POLYLINE' ? { ...e, verts: [] } : e);
    }
    return out;
  };

  const layers = new Map<string, number>();
  for (const e of sections.TABLES ?? []) if (e.type === 'LAYER') layers.set(str(e, 2), Math.abs(get(e, 62, 7)));
  const blocks = new Map<string, Block>();
  let blk: Block | null = null;
  for (const e of fold(sections.BLOCKS ?? [])) {
    if (e.type === 'BLOCK') blocks.set(str(e, 2), (blk = { bx: get(e, 10), by: get(e, 20), ents: [] }));
    else if (e.type === 'ENDBLK') blk = null;
    else blk?.ents.push(e);
  }

  const max = opts.maxEntities ?? 200000;
  const skipped: Record<string, number> = {};
  const skip = (k: string) => { skipped[k] = (skipped[k] ?? 0) + 1; };
  const out: string[] = [];
  let count = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = ([x, y]: Pt) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); };
  const ok = (ps: Pt[]) => ps.length > 0 && ps.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  const ve = (col: string) => `stroke="${col}" vector-effect="non-scaling-stroke"`;

  const colour = (e: Ent, inherited: string) => {
    const c = Math.abs(get(e, 62, 256));
    if (c === 0) return inherited;
    const aci = c === 256 ? layers.get(str(e, 8)) ?? 7 : c;
    return PALETTE[aci] ?? '#111';
  };
  const poly = (ps: Pt[], m: M, col: string) => {
    const w = ps.map((q) => ap(m, q));
    if (!ok(w)) return false;
    w.forEach(grow);
    out.push(`<polyline points="${w.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(' ')}" ${ve(col)}/>`);
    return true;
  };
  const textEl = (s: string, at: Pt, h: number, rotDeg: number, m: M, col: string) => {
    const p = ap(m, at), sc = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])), fh = h * sc;
    const rot = rotDeg + (Math.atan2(m[1], m[0]) * 180) / Math.PI;
    if (!ok([p]) || !Number.isFinite(fh) || !Number.isFinite(rot) || fh <= 0) return false;
    const rows = s.split('\n');
    const r = (rot * Math.PI) / 180, wd = Math.max(...rows.map((t) => t.length)) * 0.6 * fh, ht = rows.length * 1.2 * fh;
    for (const [dx, dy] of [[0, 0], [wd, 0], [0, fh], [wd, -ht + fh]] as Pt[])
      grow([p[0] + dx * Math.cos(r) - dy * Math.sin(r), p[1] + dx * Math.sin(r) + dy * Math.cos(r)]);
    rows.forEach((row, i) => {
      if (row) out.push(`<text transform="translate(${fmt(p[0])},${fmt(p[1])}) scale(1,-1) rotate(${fmt(-rot)})" y="${fmt(i * 1.2 * fh)}" font-size="${fmt(fh)}" fill="${col}" stroke="none">${esc(row)}</text>`);
    });
    return true;
  };

  const draw = (e: Ent, m: M, inherited: string, depth: number): boolean => {
    const col = colour(e, inherited);
    switch (e.type) {
      case 'LINE': return poly([[get(e, 10), get(e, 20)], [get(e, 11), get(e, 21)]], m, col);
      case 'LWPOLYLINE': {
        const v: { pt: Pt; b: number }[] = [];
        for (const [c, val] of e.p) {
          if (c === 10) v.push({ pt: [parseFloat(val), NaN], b: 0 });
          else if (c === 20 && v.length) v[v.length - 1]!.pt[1] = parseFloat(val);
          else if (c === 42 && v.length) v[v.length - 1]!.b = parseFloat(val) || 0;
        }
        return poly(bulged(v, (get(e, 70) & 1) === 1), m, col);
      }
      case 'POLYLINE': {
        const v = (e.verts ?? []).filter((x) => !(get(x, 70) & 16)).map((x) => ({ pt: [get(x, 10), get(x, 20)] as Pt, b: get(x, 42) }));
        return poly(bulged(v, (get(e, 70) & 1) === 1), m, col);
      }
      case 'CIRCLE': case 'POINT': {
        const c: Pt = [get(e, 10), get(e, 20)], r = e.type === 'POINT' ? 0 : get(e, 40);
        const uniform = Math.abs(m[0] * m[0] + m[1] * m[1] - m[2] * m[2] - m[3] * m[3]) < 1e-9 && Math.abs(m[0] * m[2] + m[1] * m[3]) < 1e-9;
        if (r > 0 && !uniform) return poly(arc(c[0], c[1], r, 0, 2 * Math.PI), m, col);
        const w = ap(m, c), wr = r * Math.hypot(m[0], m[1]);
        if (!ok([w]) || !Number.isFinite(wr)) return false;
        grow([w[0] - wr, w[1] - wr]); grow([w[0] + wr, w[1] + wr]);
        out.push(r > 0 ? `<circle cx="${fmt(w[0])}" cy="${fmt(w[1])}" r="${fmt(wr)}" ${ve(col)}/>`
          : `<circle cx="${fmt(w[0])}" cy="${fmt(w[1])}" r="\u0003" fill="${col}" stroke="none" vector-effect="non-scaling-stroke"/>`);
        return true;
      }
      case 'ARC': {
        const a0 = get(e, 50), a1 = get(e, 51);
        const sweep = ((((a1 - a0) % 360) + 360) % 360) || 360;
        return poly(arc(get(e, 10), get(e, 20), get(e, 40), (a0 * Math.PI) / 180, (sweep * Math.PI) / 180), m, col);
      }
      case 'ELLIPSE': {
        const cx = get(e, 10), cy = get(e, 20), mx = get(e, 11), my = get(e, 21), k = get(e, 40, 1);
        const t0 = get(e, 41), t1 = get(e, 42, 2 * Math.PI);
        let sw = t1 - t0; if (sw <= 0) sw += 2 * Math.PI;
        const n = Math.max(8, Math.ceil(sw / STEP));
        if (!Number.isFinite(n) || n > 1e5) return false;
        const ps = Array.from({ length: n + 1 }, (_, i) => {
          const t = t0 + (sw * i) / n, c = Math.cos(t), s = Math.sin(t);
          return [cx + c * mx - s * k * my, cy + c * my + s * k * mx] as Pt;
        });
        return poly(ps, m, col);
      }
      case 'SPLINE': {
        const fit = pts(e, 11);
        return poly(fit.length >= 2 ? fit : pts(e, 10), m, col);
      }
      case 'TEXT': {
        const aligned = (get(e, 72) || get(e, 73)) && e.p.some((q) => q[0] === 11);
        const at: Pt = aligned ? [get(e, 11), get(e, 21)] : [get(e, 10), get(e, 20)];
        return textEl(textClean(str(e, 1)), at, get(e, 40, 1), get(e, 50), m, col);
      }
      case 'MTEXT': {
        const raw = e.p.filter((q) => q[0] === 3).map((q) => q[1]).join('') + str(e, 1);
        const rot = e.p.some((q) => q[0] === 11) ? (Math.atan2(get(e, 21), get(e, 11)) * 180) / Math.PI : get(e, 50);
        return textEl(mtextClean(raw), [get(e, 10), get(e, 20)], get(e, 40, 1), rot, m, col);
      }
      case 'INSERT': case 'DIMENSION': {
        const b = blocks.get(str(e, 2));
        if (!b || depth >= 8) { skip(b ? '(depth)' : `${e.type} (missing block)`); return true; }
        const ins = e.type === 'INSERT', r = ins ? (get(e, 50) * Math.PI) / 180 : 0;
        const sx = ins ? get(e, 41, 1) : 1, sy = ins ? get(e, 42, 1) : 1, cs = Math.cos(r), sn = Math.sin(r);
        const local: M = [cs * sx, sn * sx, -sn * sy, cs * sy, ins ? get(e, 10) : 0, ins ? get(e, 20) : 0];
        const t = mul(m, mul(local, [1, 0, 0, 1, -b.bx, -b.by]));
        if (!t.every(Number.isFinite)) return false;
        for (const c of b.ents) visit(c, t, col, depth + 1);
        return true;
      }
      default: skip(e.type); return true;
    }
  };
  const visit = (e: Ent, m: M, inherited: string, depth: number) => {
    const ref = e.type === 'INSERT' || e.type === 'DIMENSION';
    if (!ref && count >= max) return skip('(limit)');
    const before = out.length;
    if (!draw(e, m, inherited, depth)) return skip(`${e.type} (invalid)`);
    if (!ref && out.length > before) count++;
  };
  for (const e of fold(sections.ENTITIES ?? [])) visit(e, ID, '#111', 0);

  if (count === 0) throw new Error('the DXF has no drawable entities');
  const w = maxX - minX, h = maxY - minY, mg = Math.max(w, h) * 0.02 || 1;
  const box = [minX - mg, -(maxY + mg), w + 2 * mg, h + 2 * mg].map(fmt);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.join(' ')}">`
    + `<rect x="${box[0]}" y="${box[1]}" width="${box[2]}" height="${box[3]}" fill="#fff"/>`
    + `<g transform="scale(1,-1)" fill="none" stroke-width="1">${out.join('').replaceAll('\u0003', fmt(mg / 4))}</g></svg>`;
  return { svg, entities: count, skipped, bounds: { minX, minY, maxX, maxY } };
}
