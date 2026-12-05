/*
 * STEP / IGES / BREP -> GLB for the Library's 3D viewer (docs/library.md).
 *
 * Run as a CHILD PROCESS, never in the server: OpenCascade (occt-import-js,
 * WASM) is synchronous and can take seconds or a lot of memory on a big
 * assembly, and a crash or a hang must cost one conversion, not the app.
 *
 *   node dist/library-convert.js <in> <out.glb> <step|iges|brep>
 *
 * Exit 0 and a GLB on success; otherwise a one-line reason on stderr and a
 * non-zero exit (the caller records it and the viewer SAYS it failed).
 *
 * The same child makes the Library's THUMBNAILS (a WebP, at most 640 px):
 *
 *   node dist/library-convert.js thumb <in> <out.webp> <image|pdf|svg|stl|obj|glb>
 *
 *   image  sharp (already a dependency): EXIF-rotated, resized
 *   pdf    pdfjs-dist renders page 1 onto @napi-rs/canvas (prebuilt Skia, no apt packages)
 *   svg    sharp's built-in librsvg (a DXF thumbnails from the SVG it was converted to)
 *   3D     a small software rasteriser, below: z-buffer, two lights, crease lines,
 *          4x supersampled, transparent background. STEP/IGES/BREP go through the GLB
 *          made at save time; STL, OBJ and GLB are read directly. No browser, no GPU.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface OcctMesh {
  name?: string; color?: number[];
  attributes: { position: { array: ArrayLike<number> }; normal?: { array: ArrayLike<number> } };
  index: { array: ArrayLike<number> };
}

/** Minimal glTF 2.0 binary: one node per mesh, one material per colour. */
export function meshesToGlb(meshes: OcctMesh[]): Buffer {
  const bins: Buffer[] = []; let offset = 0;
  const views: object[] = []; const accessors: object[] = []; const gMeshes: object[] = []; const materials: object[] = [];
  const matIndex = new Map<string, number>();
  const view = (buf: Buffer, target: number) => {
    const pad = (4 - (buf.length % 4)) % 4;
    views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length, target });
    bins.push(buf, Buffer.alloc(pad)); offset += buf.length + pad;
    return views.length - 1;
  };
  for (const m of meshes) {
    const pos = Float32Array.from(m.attributes.position.array);
    const idx = Uint32Array.from(m.index.array);
    if (pos.length < 9 || idx.length < 3) continue;
    const min = [Infinity, Infinity, Infinity]; const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { const v = pos[i + k]!; if (v < min[k]!) min[k] = v; if (v > max[k]!) max[k] = v; }
    if (![...min, ...max].every(Number.isFinite)) continue;
    const attributes: Record<string, number> = {};
    accessors.push({ bufferView: view(Buffer.from(pos.buffer), 34962), componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max });
    attributes.POSITION = accessors.length - 1;
    const nrm = m.attributes.normal?.array;
    if (nrm && nrm.length === pos.length) {
      accessors.push({ bufferView: view(Buffer.from(Float32Array.from(nrm).buffer), 34962), componentType: 5126, count: pos.length / 3, type: 'VEC3' });
      attributes.NORMAL = accessors.length - 1;
    }
    accessors.push({ bufferView: view(Buffer.from(idx.buffer), 34963), componentType: 5125, count: idx.length, type: 'SCALAR' });
    const c = (m.color && m.color.length >= 3 ? m.color.slice(0, 3) : [0.72, 0.74, 0.78]).map((v) => Math.min(1, Math.max(0, Number(v) || 0)));
    const key = c.map((v) => v.toFixed(3)).join(',');
    if (!matIndex.has(key)) { materials.push({ pbrMetallicRoughness: { baseColorFactor: [...c, 1], metallicFactor: 0.15, roughnessFactor: 0.6 }, doubleSided: true }); matIndex.set(key, materials.length - 1); }
    gMeshes.push({ name: String(m.name ?? '').slice(0, 120), primitives: [{ attributes, indices: accessors.length - 1, material: matIndex.get(key) }] });
  }
  if (!gMeshes.length) throw new Error('the model has no triangles to show');
  const bin = Buffer.concat(bins);
  const gltf = {
    asset: { version: '2.0', generator: 'casa library-convert' },
    scene: 0, scenes: [{ nodes: gMeshes.map((_, i) => i) }],
    nodes: gMeshes.map((_, i) => ({ mesh: i })), meshes: gMeshes, materials, accessors, bufferViews: views,
    buffers: [{ byteLength: bin.length }],
  };
  let json = Buffer.from(JSON.stringify(gltf));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(12); header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  const ch = (len: number, type: number) => { const b = Buffer.alloc(8); b.writeUInt32LE(len, 0); b.writeUInt32LE(type, 4); return b; };
  return Buffer.concat([header, ch(json.length, 0x4e4f534a), json, ch(bin.length, 0x004e4942), bin]);
}

export async function convertCad(data: Uint8Array, format: 'step' | 'iges' | 'brep'): Promise<{ glb: Buffer; meshes: number; triangles: number }> {
  const require = createRequire(import.meta.url);
  const occt = await (require('occt-import-js') as () => Promise<any>)();
  const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.001, angularDeflection: 0.25 };
  const r = format === 'step' ? occt.ReadStepFile(data, params) : format === 'iges' ? occt.ReadIgesFile(data, params) : occt.ReadBrepFile(data, params);
  if (!r || !r.success) throw new Error(`OpenCascade could not read this ${format.toUpperCase()} file`);
  const meshes = (r.meshes ?? []) as OcctMesh[];
  if (!meshes.length) throw new Error(`the ${format.toUpperCase()} file contains no solid geometry`);
  const triangles = meshes.reduce((n, m) => n + Math.floor((m.index?.array?.length ?? 0) / 3), 0);
  return { glb: meshesToGlb(meshes), meshes: meshes.length, triangles };
}

// ---------------------------------------------------------- thumbnails ---

export const THUMB_PX = 640;
export type ThumbKind = 'image' | 'pdf' | 'svg' | 'stl' | 'obj' | 'glb';
export const THUMB_KINDS: readonly ThumbKind[] = ['image', 'pdf', 'svg', 'stl', 'obj', 'glb'];

/** A triangle soup: 9 floats per triangle, and an RGB (0..1) per triangle. */
export interface Soup { pos: Float32Array; col: Float32Array }
const GREY = [0.74, 0.76, 0.8];

export function parseStl(buf: Buffer): Soup {
  const n = buf.length >= 84 ? buf.readUInt32LE(80) : -1;
  if (n >= 0 && 84 + n * 50 === buf.length) {
    const pos = new Float32Array(n * 9);
    for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) pos[i * 9 + k] = buf.readFloatLE(84 + i * 50 + 12 + k * 4);
    return { pos, col: new Float32Array(n * 3).fill(-1) };
  }
  const txt = buf.toString('latin1');
  const out: number[] = [];
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  for (let m; (m = re.exec(txt));) out.push(Number(m[1]), Number(m[2]), Number(m[3]));
  const tris = Math.floor(out.length / 9);
  if (!tris) throw new Error('the STL file has no triangles');
  return { pos: Float32Array.from(out.slice(0, tris * 9)), col: new Float32Array(tris).fill(-1) };
}

export function parseObj(text: string): Soup {
  const v: number[] = []; const out: number[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'v') v.push(Number(t[1]), Number(t[2]), Number(t[3]));
    else if (t[0] === 'f' && t.length >= 4) {
      const idx = t.slice(1).map((x) => { const i = parseInt(x, 10); return i < 0 ? v.length / 3 + i : i - 1; });
      for (let k = 1; k + 1 < idx.length; k++) for (const j of [idx[0]!, idx[k]!, idx[k + 1]!]) out.push(v[j * 3] ?? NaN, v[j * 3 + 1] ?? NaN, v[j * 3 + 2] ?? NaN);
    }
  }
  if (!out.length) throw new Error('the OBJ file has no faces');
  return { pos: Float32Array.from(out), col: new Float32Array(out.length / 3).fill(-1) };
}

type M4 = number[];
const mul = (a: M4, b: M4): M4 => { const o = new Array(16).fill(0); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) o[j * 4 + i] += a[k * 4 + i]! * b[j * 4 + k]!; return o; };
function trs(n: { matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }): M4 {
  if (n.matrix?.length === 16) return n.matrix;
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1]; const [sx, sy, sz] = n.scale ?? [1, 1, 1]; const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [(1 - 2 * (y! * y! + z! * z!)) * sx!, 2 * (x! * y! + z! * w!) * sx!, 2 * (x! * z! - y! * w!) * sx!, 0,
    2 * (x! * y! - z! * w!) * sy!, (1 - 2 * (x! * x! + z! * z!)) * sy!, 2 * (y! * z! + x! * w!) * sy!, 0,
    2 * (x! * z! + y! * w!) * sz!, 2 * (y! * z! - x! * w!) * sz!, (1 - 2 * (x! * x! + y! * y!)) * sz!, 0, tx!, ty!, tz!, 1];
}

/** glTF 2.0 binary: every triangle primitive of the default scene, with node transforms and base colours. */
export function parseGlb(buf: Buffer): Soup {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB file');
  const jlen = buf.readUInt32LE(12);
  const g = JSON.parse(buf.subarray(20, 20 + jlen).toString('utf8'));
  const binAt = 20 + jlen + 8; const bin = buf.subarray(binAt, binAt + (buf.length > binAt ? buf.readUInt32LE(20 + jlen) : 0));
  if ((g.extensionsRequired ?? []).length) throw new Error(`the GLB needs ${g.extensionsRequired.join(', ')}, which the thumbnailer does not read`);
  const acc = (i: number, comps: number): ArrayLike<number> => {
    const a = g.accessors[i]; const bv = g.bufferViews[a.bufferView];
    const C = ({ 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array } as Record<number, any>)[a.componentType];
    if (!C || bv.buffer !== 0) throw new Error('unsupported GLB accessor');
    const stride = bv.byteStride || C.BYTES_PER_ELEMENT * comps; const base = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const out = new Float64Array(a.count * comps);
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const rd = (o: number) => (C === Float32Array ? dv.getFloat32(o, true) : C === Uint32Array ? dv.getUint32(o, true) : C === Uint16Array ? dv.getUint16(o, true) : dv.getUint8(o));
    for (let e = 0; e < a.count; e++) for (let k = 0; k < comps; k++) out[e * comps + k] = rd(base + e * stride + k * C.BYTES_PER_ELEMENT);
    return out;
  };
  const pos: number[] = []; const col: number[] = [];
  const walk = (ni: number, parent: M4) => {
    const n = g.nodes[ni]; const m = mul(parent, trs(n));
    if (n.mesh !== undefined) for (const p of g.meshes[n.mesh].primitives) {
      if ((p.mode ?? 4) !== 4 || p.attributes?.POSITION === undefined) continue;
      const P = acc(p.attributes.POSITION, 3); const cnt = P.length / 3;
      const I = p.indices !== undefined ? acc(p.indices, 1) : Array.from({ length: cnt }, (_, i) => i);
      const c = g.materials?.[p.material]?.pbrMetallicRoughness?.baseColorFactor ?? GREY;
      for (let t = 0; t + 2 < I.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const j = I[t + k]! * 3; const x = P[j]!, y = P[j + 1]!, z = P[j + 2]!;
          pos.push(m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!);
        }
        col.push(c[0], c[1], c[2]);
      }
    }
    for (const ch of n.children ?? []) walk(ch, m);
  };
  const scene = g.scenes?.[g.scene ?? 0];
  const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const ni of scene?.nodes ?? (g.nodes ?? []).map((_: unknown, i: number) => i)) walk(ni, I4);
  if (!pos.length) throw new Error('the model has no triangles to show');
  return { pos: Float32Array.from(pos), col: Float32Array.from(col) };
}

/**
 * Draw a triangle soup to RGBA: orthographic, from the same three-quarter view the
 * 3D viewer opens on, a key and a fill light plus sky, a faint specular, and a
 * darker line where neighbouring faces meet at an angle (reads like a CAD view).
 * Transparent background, so the card behind it shows through.
 */
export function rasterize(s: Soup, o: { zUp: boolean; w: number; h: number }): Buffer {
  const { w: W, h: H } = o; const P = s.pos; const T = Math.floor(P.length / 9);
  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (let i = 0; i < T * 9; i += 3) {
    const x = P[i]!, y = P[i + 1]!, z = P[i + 2]!;
    if (!Number.isFinite(x + y + z)) continue;
    if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; if (z < mnz) mnz = z; if (z > mxz) mxz = z;
  }
  if (!Number.isFinite(mnx + mxx)) throw new Error('the model is empty');
  const cx = (mnx + mxx) / 2, cy = (mny + mxy) / 2, cz = (mnz + mxz) / 2;
  const norm = (v: number[]) => { const l = Math.hypot(v[0]!, v[1]!, v[2]!) || 1; return [v[0]! / l, v[1]! / l, v[2]! / l]; };
  const cross = (a: number[], b: number[]) => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
  const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const up = o.zUp ? [0, 0, 1] : [0, 1, 0];
  const e = norm(o.zUp ? [1, -1.2, 0.8] : [1, 0.8, 1.2]);          // toward the camera
  const r = norm(cross([-e[0]!, -e[1]!, -e[2]!], up)); const u = cross(r, [-e[0]!, -e[1]!, -e[2]!]);
  // Project every vertex once: screen x/y in model units, depth toward the camera.
  const S = new Float32Array(T * 9);
  let pnx = Infinity, pny = Infinity, pxx = -Infinity, pxy = -Infinity;
  for (let i = 0; i < T * 9; i += 3) {
    const x = P[i]! - cx, y = P[i + 1]! - cy, z = P[i + 2]! - cz;
    const sx = x * r[0]! + y * r[1]! + z * r[2]!, sy = x * u[0]! + y * u[1]! + z * u[2]!, sz = x * e[0]! + y * e[1]! + z * e[2]!;
    S[i] = sx; S[i + 1] = sy; S[i + 2] = sz;
    if (Number.isFinite(sx + sy)) { if (sx < pnx) pnx = sx; if (sx > pxx) pxx = sx; if (sy < pny) pny = sy; if (sy > pxy) pxy = sy; }
  }
  const k = Math.min((W * 0.8) / Math.max(pxx - pnx, 1e-9), (H * 0.8) / Math.max(pxy - pny, 1e-9));
  const ox = W / 2 - ((pnx + pxx) / 2) * k, oy = H / 2 + ((pny + pxy) / 2) * k;
  const depth = new Float32Array(W * H).fill(-Infinity); const face = new Int32Array(W * H).fill(-1);
  const rgb = new Float32Array(T * 3); const nrm = new Float32Array(T * 3);
  const L1 = norm([e[0]! + u[0]! * 0.9 - r[0]! * 0.5, e[1]! + u[1]! * 0.9 - r[1]! * 0.5, e[2]! + u[2]! * 0.9 - r[2]! * 0.5]);
  const L2 = norm([e[0]! + r[0]! * 0.9 - u[0]! * 0.2, e[1]! + r[1]! * 0.9 - u[1]! * 0.2, e[2]! + r[2]! * 0.9 - u[2]! * 0.2]);
  const Hh = norm([L1[0]! + e[0]!, L1[1]! + e[1]!, L1[2]! + e[2]!]);
  for (let t = 0; t < T; t++) {
    const i = t * 9;
    let n = norm(cross([P[i + 3]! - P[i]!, P[i + 4]! - P[i + 1]!, P[i + 5]! - P[i + 2]!], [P[i + 6]! - P[i]!, P[i + 7]! - P[i + 1]!, P[i + 8]! - P[i + 2]!]));
    if (dot(n, e) < 0) n = [-n[0]!, -n[1]!, -n[2]!];                  // double-sided
    nrm[t * 3] = n[0]!; nrm[t * 3 + 1] = n[1]!; nrm[t * 3 + 2] = n[2]!;
    const light = 0.3 + 0.62 * Math.max(0, dot(n, L1)) + 0.2 * Math.max(0, dot(n, L2)) + 0.1 * (dot(n, up) * 0.5 + 0.5);
    const spec = 0.16 * Math.pow(Math.max(0, dot(n, Hh)), 28);
    const c = s.col[t * 3]! >= 0 ? [s.col[t * 3]!, s.col[t * 3 + 1]!, s.col[t * 3 + 2]!] : GREY;
    for (let q = 0; q < 3; q++) rgb[t * 3 + q] = Math.min(1, c[q]! * light + spec);
    // fill
    const x0 = ox + S[i]! * k, y0 = oy - S[i + 1]! * k, z0 = S[i + 2]!;
    const x1 = ox + S[i + 3]! * k, y1 = oy - S[i + 4]! * k, z1 = S[i + 5]!;
    const x2 = ox + S[i + 6]! * k, y2 = oy - S[i + 7]! * k, z2 = S[i + 8]!;
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (!(Math.abs(area) > 1e-12)) continue;
    const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2))), bx1 = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
    const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2))), by1 = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    for (let py = by0; py <= by1; py++) {
      const yc = py + 0.5;
      for (let px = bx0; px <= bx1; px++) {
        const xc = px + 0.5;
        const w0 = ((x1 - xc) * (y2 - yc) - (x2 - xc) * (y1 - yc)) / area;
        const w1 = ((x2 - xc) * (y0 - yc) - (x0 - xc) * (y2 - yc)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * z0 + w1 * z1 + w2 * z2; const at = py * W + px;
        if (z > depth[at]!) { depth[at] = z; face[at] = t; }
      }
    }
  }
  const out = Buffer.alloc(W * H * 4);
  const span = Math.max(mxx - mnx, mxy - mny, mxz - mnz) || 1;
  for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
    const at = py * W + px; const t = face[at]!;
    if (t < 0) continue;
    // A crease: a neighbour on another face turned more than ~35 degrees, or well behind (a silhouette over the part itself).
    let edge = 0;
    for (const nb of [at + 1, at + W]) {
      const f = px + 1 < W && py + 1 < H ? face[nb]! : -1;
      if (f < 0 || f === t) continue;
      const d = nrm[t * 3]! * nrm[f * 3]! + nrm[t * 3 + 1]! * nrm[f * 3 + 1]! + nrm[t * 3 + 2]! * nrm[f * 3 + 2]!;
      if (d < 0.82 || Math.abs(depth[at]! - depth[nb]!) > span * 0.02) edge = 1;
    }
    const dim = edge ? 0.62 : 1;
    for (let q = 0; q < 3; q++) out[at * 4 + q] = Math.round(255 * Math.pow(rgb[t * 3 + q]! * dim, 1 / 1.15));
    out[at * 4 + 3] = 255;
  }
  return out;
}

const Z_UP_THUMB = new Set<ThumbKind>(['stl']);
export async function makeThumb(input: string, kind: ThumbKind, o: { zUp?: boolean } = {}): Promise<Buffer> {
  const require = createRequire(import.meta.url);
  const sharp = (await import('sharp')).default;
  const webp = (img: import('sharp').Sharp) => img.webp({ quality: 80, alphaQuality: 90, effort: 4 }).toBuffer();
  if (kind === 'image') return webp(sharp(input, { limitInputPixels: 100e6, failOn: 'error' }).rotate().resize(THUMB_PX, THUMB_PX, { fit: 'inside', withoutEnlargement: true }));
  if (kind === 'svg') {
    return webp(sharp(input, { density: 144, limitInputPixels: 100e6 }).resize(THUMB_PX, THUMB_PX, { fit: 'inside' }).flatten({ background: '#ffffff' }));
  }
  if (kind === 'pdf') {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const fonts = join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts/');
    const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(input)), isEvalSupported: false, standardFontDataUrl: fonts, verbosity: 0 } as any).promise;
    const page = await doc.getPage(1);
    const v0 = page.getViewport({ scale: 1 }); const vp = page.getViewport({ scale: (THUMB_PX * 1.5) / Math.max(v0.width, v0.height) });
    const { canvas, context } = (doc as any).canvasFactory.create(Math.ceil(vp.width), Math.ceil(vp.height));
    context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport: vp, canvas } as any).promise;
    const png = canvas.toBuffer('image/png') as Buffer;
    await doc.destroy();
    return webp(sharp(png).resize(THUMB_PX, THUMB_PX, { fit: 'inside' }));
  }
  const buf = readFileSync(input);
  const soup = kind === 'stl' ? parseStl(buf) : kind === 'obj' ? parseObj(buf.toString('utf8')) : parseGlb(buf);
  const SS = 3, W = 640, H = 480;                                     // 4:3, the card's shape; supersampled for smooth edges
  const raw = rasterize(soup, { zUp: o.zUp ?? Z_UP_THUMB.has(kind), w: W * SS, h: H * SS });
  return webp(sharp(raw, { raw: { width: W * SS, height: H * SS, channels: 4 } }).resize(W, H, { kernel: 'lanczos3' }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href && process.argv[2] === 'thumb') {
  const [, input, output, kind, up] = process.argv.slice(2);
  if (!input || !output || !THUMB_KINDS.includes(kind as ThumbKind)) { process.stderr.write(`usage: library-convert thumb <in> <out.webp> <${THUMB_KINDS.join('|')}> [zup|yup]\n`); process.exit(2); }
  makeThumb(input, kind as ThumbKind, up ? { zUp: up === 'zup' } : {}).then((b) => {
    writeFileSync(output, b);
    process.stdout.write(JSON.stringify({ bytes: b.length }) + '\n');
  }, (e: Error) => { process.stderr.write(`${String(e?.message ?? e).split('\n')[0]}\n`); process.exit(1); });
} else if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [input, output, format] = process.argv.slice(2);
  if (!input || !output || !['step', 'iges', 'brep'].includes(format ?? '')) { process.stderr.write('usage: library-convert <in> <out.glb> <step|iges|brep>\n'); process.exit(2); }
  convertCad(readFileSync(input), format as 'step').then((r) => {
    writeFileSync(output, r.glb);
    process.stdout.write(JSON.stringify({ meshes: r.meshes, triangles: r.triangles, bytes: r.glb.length }) + '\n');
  }, (e: Error) => { process.stderr.write(`${e?.message ?? e}\n`); process.exit(1); });
}
