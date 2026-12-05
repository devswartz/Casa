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
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [input, output, format] = process.argv.slice(2);
  if (!input || !output || !['step', 'iges', 'brep'].includes(format ?? '')) { process.stderr.write('usage: library-convert <in> <out.glb> <step|iges|brep>\n'); process.exit(2); }
  convertCad(readFileSync(input), format as 'step').then((r) => {
    writeFileSync(output, r.glb);
    process.stdout.write(JSON.stringify({ meshes: r.meshes, triangles: r.triangles, bytes: r.glb.length }) + '\n');
  }, (e: Error) => { process.stderr.write(`${e?.message ?? e}\n`); process.exit(1); });
}
