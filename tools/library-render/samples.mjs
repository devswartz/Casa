// Sample files for the Library screenshots (tools/library-render/shots.mjs):
// photo-like JPEGs, real PDFs (printed by Chromium), a DXF floor plan, and
// STL parts, all generated here so nothing private or licensed is needed.
import sharp from 'sharp';

/** A "photo": an SVG scene rasterised to JPEG, with a little grain so it reads as a picture. */
export async function photo(kind, w = 1600, h = 1200) {
  const S = {
    garage: `<defs><linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c9c2b4"/><stop offset="1" stop-color="#8f877a"/></linearGradient>
      <linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5d5a55"/><stop offset="1" stop-color="#2f2d2a"/></linearGradient></defs>
      <rect width="1600" height="1200" fill="url(#w)"/><rect y="900" width="1600" height="300" fill="url(#f)"/>
      ${[0, 1, 2].map((i) => `<rect x="${240 + i * 420}" y="${300 + i * 0}" width="360" height="26" rx="4" fill="#8a5a2b"/><rect x="${250 + i * 420}" y="326" width="18" height="70" fill="#444"/><rect x="${562 + i * 420}" y="326" width="18" height="70" fill="#444"/>
        <rect x="${270 + i * 420}" y="${220}" width="${90 + i * 20}" height="80" rx="6" fill="${['#2f6fb0', '#c94f3d', '#e2b33c'][i]}"/><rect x="${400 + i * 420}" y="250" width="60" height="50" rx="5" fill="#6f7b86"/>`).join('')}
      <rect x="240" y="600" width="1200" height="26" rx="4" fill="#8a5a2b"/><rect x="300" y="520" width="200" height="80" rx="8" fill="#3f8a5a"/><rect x="560" y="540" width="120" height="60" rx="6" fill="#d8d2c4"/>`,
    shed: `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7fb2e5"/><stop offset="1" stop-color="#dcebf7"/></linearGradient></defs>
      <rect width="1600" height="1200" fill="url(#s)"/><rect y="820" width="1600" height="380" fill="#5f8f3e"/><rect y="820" width="1600" height="40" fill="#4c7a31"/>
      <polygon points="520,520 800,330 1080,520" fill="#7a4a2a"/><rect x="560" y="520" width="480" height="330" fill="#b98b5c"/><rect x="740" y="640" width="120" height="210" fill="#5b3b22"/>
      <rect x="600" y="580" width="90" height="70" fill="#dfe9f2" stroke="#5b3b22" stroke-width="8"/><circle cx="1350" cy="220" r="80" fill="#fff6cf"/>
      <ellipse cx="300" cy="800" rx="160" ry="120" fill="#3f6f2a"/><rect x="290" y="800" width="22" height="60" fill="#5b3b22"/>`,
    kitchen: `<rect width="1600" height="1200" fill="#efe9df"/><rect y="760" width="1600" height="440" fill="#d8cbb5"/>
      <rect x="120" y="180" width="1360" height="300" rx="10" fill="#f8f6f2" stroke="#d5cec2" stroke-width="6"/>${[0, 1, 2, 3].map((i) => `<rect x="${150 + i * 335}" y="210" width="300" height="240" rx="8" fill="#fff" stroke="#e0d9cd" stroke-width="4"/><rect x="${285 + i * 335}" y="420" width="30" height="8" rx="4" fill="#9a9184"/>`).join('')}
      <rect x="120" y="640" width="1360" height="40" fill="#3b4148"/><rect x="120" y="680" width="1360" height="420" fill="#4a7a8c"/>${[0, 1, 2, 3].map((i) => `<rect x="${150 + i * 335}" y="710" width="300" height="360" rx="8" fill="#55889b"/><rect x="${285 + i * 335}" y="730" width="30" height="8" rx="4" fill="#d9d2c4"/>`).join('')}
      <rect x="980" y="560" width="160" height="80" rx="10" fill="#c0c5ca"/><circle cx="420" cy="600" r="40" fill="#5fae5f"/><rect x="400" y="600" width="40" height="40" fill="#b87b4b"/>`,
    tile: `<rect width="1600" height="1200" fill="#e8e3da"/>${Array.from({ length: 48 }, (_, i) => { const x = (i % 8) * 200, y = Math.floor(i / 8) * 200; return `<rect x="${x + 6}" y="${y + 6}" width="188" height="188" fill="${['#2d5f73', '#e9e4dc', '#c8a46b', '#2d5f73'][(i + Math.floor(i / 8)) % 4]}"/>`; }).join('')}`,
    paint: `<rect width="1600" height="1200" fill="#f1efe9"/>${['#9cb7a2', '#6f8f7a', '#c9d6c4', '#4f6b5c', '#e3e8dc'].map((c, i) => `<rect x="${130 + i * 280}" y="260" width="230" height="680" rx="18" fill="${c}"/><text x="${245 + i * 280}" y="1000" font-family="Helvetica" font-size="40" text-anchor="middle" fill="#555">S${400 + i * 7}</text>`).join('')}`,
  }[kind];
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200" viewBox="0 0 1600 1200">${S}</svg>`);
  const noise = await sharp(Buffer.from(Array.from({ length: 400 * 300 }, () => 118 + Math.floor(Math.random() * 20))), { raw: { width: 400, height: 300, channels: 1 } }).resize(w, h).png().toBuffer();
  return sharp(svg).resize(w, h).composite([{ input: noise, blend: 'soft-light' }]).jpeg({ quality: 84 }).toBuffer();
}

/** A gear: an outline sampled by angle (star-shaped), with a bore, extruded to `t`. Binary STL. */
export function gearStl({ teeth = 18, r = 30, depth = 4, bore = 8, t = 8 } = {}) {
  const N = teeth * 8; const out = []; const tri = (a, b, c) => out.push([a, b, c]);
  const R = (i) => { const f = (i % 8) / 8; return f < 0.25 || f >= 0.75 ? r : r - depth; };
  const P = (i, rad, z) => { const a = (i / N) * Math.PI * 2; return [Math.cos(a) * rad, Math.sin(a) * rad, z]; };
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const o0 = P(i, R(i), 0), o1 = P(j, R(i), 0), O0 = P(i, R(i), t), O1 = P(j, R(i), t);
    const i0 = P(i, bore, 0), i1 = P(j, bore, 0), I0 = P(i, bore, t), I1 = P(j, bore, t);
    tri(i0, o1, o0); tri(i0, i1, o1); tri(I0, O0, O1); tri(I0, O1, I1);           // faces
    tri(o0, o1, O1); tri(o0, O1, O0); tri(i0, I1, i1); tri(i0, I0, I1);           // outer and bore walls
    if (R(i) !== R(j)) { const a = P(j, R(i), 0), b = P(j, R(j), 0), A = P(j, R(i), t), B = P(j, R(j), t); tri(a, b, B); tri(a, B, A); }
  }
  return stl(out);
}
/** An L-bracket with a gusset, from boxes. Binary STL. */
export function bracketStl() {
  const out = [];
  const box = (x0, y0, z0, x1, y1, z1) => { const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
    for (const [a, b, c, d] of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7]]) out.push([v[a], v[b], v[c]], [v[a], v[c], v[d]]); };
  box(0, 0, 0, 80, 40, 6); box(0, 0, 0, 6, 40, 70);
  for (let k = 0; k < 10; k++) box(6, 17, 6, 6 + (10 - k) * 6, 23, 6 + (k + 1) * 6);  // a stepped gusset
  return stl(out);
}
function stl(tris) {
  const b = Buffer.alloc(84 + tris.length * 50); b.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.flat().forEach((f, k) => b.writeFloatLE(f, 84 + i * 50 + 12 + k * 4)));
  return b;
}

/** A small floor plan as DXF (lines, an arc door swing, a circle, labels). */
export function planDxf() {
  const d = ['0', 'SECTION', '2', 'ENTITIES'];
  const line = (a, b, c, e) => d.push('0', 'LINE', '8', '0', '10', a, '20', b, '11', c, '21', e);
  line(0, 0, 4000, 0); line(4000, 0, 4000, 3000); line(4000, 3000, 0, 3000); line(0, 3000, 0, 0); line(2500, 0, 2500, 3000); line(0, 1800, 2500, 1800);
  line(100, 100, 3900, 100); line(3900, 100, 3900, 2900); line(3900, 2900, 100, 2900); line(100, 2900, 100, 100);
  for (let x = 2700; x < 3800; x += 220) line(x, 2500, x + 180, 2500);
  d.push('0', 'CIRCLE', '8', '0', '62', '1', '10', 3300, '20', 600, '40', 300, '0', 'ARC', '8', '0', '10', 2500, '20', 900, '40', 800, '50', 90, '51', 180,
    '0', 'TEXT', '8', '0', '10', 600, '20', 2300, '40', 180, '1', 'Workshop', '0', 'TEXT', '8', '0', '10', 2800, '20', 2100, '40', 180, '1', 'Store',
    '0', 'TEXT', '8', '0', '10', 600, '20', 800, '40', 140, '1', 'Bench', '0', 'ENDSEC', '0', 'EOF');
  return d.join('\n');
}

/** A PDF printed by Chromium from a little HTML document. */
export async function pdf(browser, title, rows, accent = '#2f6fb0') {
  const p = await browser.newPage();
  await p.setContent(`<html><body style="font:14px Helvetica,Arial;margin:48px;color:#222">
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:4px solid ${accent};padding-bottom:14px">
      <h1 style="margin:0;font-size:30px;color:${accent}">${title}</h1><div style="text-align:right;color:#666">Ref 2026-114<br>3 December 2026</div></div>
    <p style="margin:26px 0;color:#555;line-height:1.5">Thank you for the enquiry. Below is the breakdown we discussed on site, including materials, labour and delivery. Prices are valid for 30 days.</p>
    <table style="width:100%;border-collapse:collapse">${rows.map(([a, b], i) => `<tr style="background:${i % 2 ? '#f4f6f8' : '#fff'}"><td style="padding:10px">${a}</td><td style="padding:10px;text-align:right">${b}</td></tr>`).join('')}</table>
    <div style="margin-top:30px;height:180px;border-radius:8px;background:linear-gradient(135deg,${accent}22,${accent}55)"></div></body></html>`);
  const b = await p.pdf({ format: 'A4', printBackground: true });
  await p.close();
  return b;
}
