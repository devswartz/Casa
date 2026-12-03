#!/usr/bin/env node
/*
 * Regenerates demo/media/img/ — every poster, backdrop and cover in the
 * reviewer demo's sample library. Drawn here from plain SVG shapes and system
 * fonts (DejaVu, Bitstream Vera licence) and rasterised by sharp; no
 * third-party artwork. Run after `npm run build` (it reads the catalog from
 * dist/): node tools/demo-media/make-images.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { DEMO_BOOKS, DEMO_MOVIES, DEMO_SERIES, DEMO_TITLES } from '../../dist/media-demo-catalog.js';
import { demoImageName } from '../../dist/media-demo.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = join(root, 'demo', 'media', 'img');
mkdirSync(out, { recursive: true });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A motif centred at (cx, cy) with size r, in the ink colour. */
function motif(kind, cx, cy, r, ink) {
  const o = `fill="none" stroke="${ink}" stroke-width="${Math.max(2, r / 18)}" stroke-linecap="round" opacity="0.85"`;
  const f = `fill="${ink}" opacity="0.85"`;
  switch (kind) {
    case 'orbit': return `<circle cx="${cx}" cy="${cy}" r="${r * 0.32}" ${f}/><ellipse cx="${cx}" cy="${cy}" rx="${r}" ry="${r * 0.38}" transform="rotate(-18 ${cx} ${cy})" ${o}/><circle cx="${cx + r * 0.92}" cy="${cy - r * 0.32}" r="${r * 0.08}" ${f}/>`;
    case 'waves': return [0, 1, 2, 3].map((i) => `<path d="M${cx - r} ${cy - r * 0.45 + i * r * 0.3} q${r / 4} ${-r * 0.22} ${r / 2} 0 t${r / 2} 0 t${r / 2} 0 t${r / 2} 0" ${o}/>`).join('');
    case 'grid': return [0, 1, 2].map((i) => [0, 1, 2].map((j) => `<rect x="${cx - r * 0.75 + i * r * 0.52}" y="${cy - r * 0.75 + j * r * 0.52}" width="${r * 0.42}" height="${r * 0.42}" rx="${r * 0.08}" ${(i + j) % 2 ? o : f}/>`).join('')).join('');
    case 'pines': return [-1, 0, 1].map((i) => `<path d="M${cx + i * r * 0.6} ${cy - r * (i === 0 ? 0.9 : 0.6)} l${r * 0.32} ${r * 1.2} h${-r * 0.64} z" ${f}/>`).join('');
    case 'map': return `<path d="M${cx - r} ${cy - r * 0.6} l${r * 0.66} ${-r * 0.2} l${r * 0.66} ${r * 0.2} l${r * 0.66} ${-r * 0.2} v${r * 1.2} l${-r * 0.66} ${r * 0.2} l${-r * 0.66} ${-r * 0.2} l${-r * 0.66} ${r * 0.2} z" ${o}/><path d="M${cx - r * 0.6} ${cy + r * 0.3} q${r * 0.4} ${-r * 0.8} ${r * 0.9} ${-r * 0.3}" ${o} stroke-dasharray="${r / 10} ${r / 10}"/><circle cx="${cx + r * 0.35}" cy="${cy - r * 0.05}" r="${r * 0.09}" ${f}/>`;
    case 'bars': return ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'].map((c, i) => `<rect x="${cx - r + i * (2 * r / 7)}" y="${cy - r * 0.7}" width="${2 * r / 7 + 1}" height="${r * 1.4}" fill="${c}"/>`).join('');
    case 'flask': return `<path d="M${cx - r * 0.18} ${cy - r * 0.9} v${r * 0.6} l${-r * 0.55} ${r * 1.0} q${-r * 0.08} ${r * 0.2} ${r * 0.15} ${r * 0.2} h${r * 1.16} q${r * 0.23} 0 ${r * 0.15} ${-r * 0.2} l${-r * 0.55} ${-r * 1.0} v${-r * 0.6}" ${o}/><circle cx="${cx - r * 0.1}" cy="${cy + r * 0.55}" r="${r * 0.1}" ${f}/><circle cx="${cx + r * 0.2}" cy="${cy + r * 0.35}" r="${r * 0.07}" ${f}/>`;
    case 'sun': return `<circle cx="${cx}" cy="${cy}" r="${r * 0.42}" ${f}/>` + Array.from({ length: 12 }, (_, i) => { const a = (i * Math.PI) / 6; return `<line x1="${cx + Math.cos(a) * r * 0.6}" y1="${cy + Math.sin(a) * r * 0.6}" x2="${cx + Math.cos(a) * r * 0.9}" y2="${cy + Math.sin(a) * r * 0.9}" ${o}/>`; }).join('');
    case 'boat': return `<path d="M${cx - r * 0.8} ${cy + r * 0.1} h${r * 1.6} l${-r * 0.35} ${r * 0.45} h${-r * 0.9} z" ${f}/><path d="M${cx} ${cy + r * 0.1} v${-r * 0.9} l${r * 0.55} ${r * 0.75} z" ${o}/><path d="M${cx - r} ${cy + r * 0.75} q${r / 4} ${-r * 0.15} ${r / 2} 0 t${r / 2} 0 t${r / 2} 0 t${r / 2} 0" ${o}/>`;
    case 'bell': return `<path d="M${cx - r * 0.6} ${cy + r * 0.45} q0 ${-r * 1.2} ${r * 0.6} ${-r * 1.2} q${r * 0.6} 0 ${r * 0.6} ${r * 1.2} z" ${f}/><circle cx="${cx}" cy="${cy + r * 0.62}" r="${r * 0.14}" ${f}/><line x1="${cx}" y1="${cy - r * 0.75}" x2="${cx}" y2="${cy - r}" ${o}/>`;
    case 'road': return `<path d="M${cx - r * 0.15} ${cy - r * 0.9} L${cx - r} ${cy + r * 0.9} M${cx + r * 0.15} ${cy - r * 0.9} L${cx + r} ${cy + r * 0.9}" ${o}/>` + [0, 1, 2, 3].map((i) => `<line x1="${cx}" y1="${cy - r * 0.7 + i * r * 0.45}" x2="${cx}" y2="${cy - r * 0.55 + i * r * 0.5}" ${o}/>`).join('');
    case 'lantern': return `<rect x="${cx - r * 0.4}" y="${cy - r * 0.5}" width="${r * 0.8}" height="${r * 1.1}" rx="${r * 0.2}" ${o}/><circle cx="${cx}" cy="${cy + r * 0.05}" r="${r * 0.22}" ${f}/><path d="M${cx - r * 0.25} ${cy - r * 0.5} q${r * 0.25} ${-r * 0.4} ${r * 0.5} 0" ${o}/>`;
    case 'bloom': return Array.from({ length: 6 }, (_, i) => { const a = (i * Math.PI) / 3; return `<ellipse cx="${cx + Math.cos(a) * r * 0.45}" cy="${cy + Math.sin(a) * r * 0.45}" rx="${r * 0.32}" ry="${r * 0.18}" transform="rotate(${i * 60} ${cx + Math.cos(a) * r * 0.45} ${cy + Math.sin(a) * r * 0.45})" ${f}/>`; }).join('') + `<circle cx="${cx}" cy="${cy}" r="${r * 0.18}" fill="#ffffff"/>`;
    case 'glass': return `<path d="M${cx - r * 0.8} ${cy + r * 0.6} l${r * 0.4} ${-r * 1.3} h${r * 0.4} l${-r * 0.1} ${r * 1.3} z" ${o}/><path d="M${cx} ${cy + r * 0.6} l${r * 0.2} ${-r * 1.0} h${r * 0.4} l${r * 0.2} ${r * 1.0} z" ${o}/><line x1="${cx - r}" y1="${cy + r * 0.6}" x2="${cx + r}" y2="${cy + r * 0.6}" ${o}/>`;
    case 'echo': return [0.25, 0.5, 0.75, 1].map((k) => `<circle cx="${cx}" cy="${cy}" r="${r * k}" ${o.replace('opacity="0.85"', `opacity="${(1.1 - k).toFixed(2)}"`)}/>`).join('');
    case 'wheel': return `<circle cx="${cx}" cy="${cy}" r="${r * 0.8}" ${o}/>` + Array.from({ length: 8 }, (_, i) => { const a = (i * Math.PI) / 4; return `<line x1="${cx}" y1="${cy}" x2="${cx + Math.cos(a) * r * 0.8}" y2="${cy + Math.sin(a) * r * 0.8}" ${o}/><circle cx="${cx + Math.cos(a) * r * 0.8}" cy="${cy + Math.sin(a) * r * 0.8}" r="${r * 0.09}" ${f}/>`; }).join('');
    default: return '';
  }
}

/** Title text, wrapped onto at most three lines. */
function lines(title, max) {
  const words = String(title).split(' ');
  const outL = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > max && cur) { outL.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
  }
  if (cur) outL.push(cur);
  return outL.slice(0, 3);
}

function card({ w, h, art, title, sub, kicker, layout }) {
  const sq = layout === 'square';
  const r = Math.min(w, h) * (layout === 'wide' ? 0.22 : sq ? 0.18 : 0.26);
  const titleSize = layout === 'wide' ? h * 0.1 : sq ? w * 0.075 : w * 0.095;
  const ls = lines(title, layout === 'wide' ? 26 : sq ? 20 : 16);
  const ty = layout === 'wide' ? h * 0.62 : sq ? h * 0.55 : h * 0.66;
  const mx = layout === 'wide' ? w * 0.74 : w / 2;
  const my = layout === 'wide' ? h * 0.42 : sq ? h * 0.25 : h * 0.33;
  const tx = layout === 'wide' ? w * 0.07 : w / 2;
  const anchor = layout === 'wide' ? 'start' : 'middle';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0.4" y2="1"><stop offset="0" stop-color="${art.b}"/><stop offset="1" stop-color="${art.a}"/></linearGradient></defs>
  <rect width="${w}" height="${h}" fill="url(#g)"/>
  ${motif(art.motif, mx, my, r, art.ink)}
  ${ls.map((l, i) => `<text x="${tx}" y="${ty + i * titleSize * 1.15}" text-anchor="${anchor}" font-family="DejaVu Serif" font-weight="bold" font-size="${titleSize}" fill="${art.ink}">${esc(l)}</text>`).join('')}
  ${sub ? `<text x="${tx}" y="${ty + ls.length * titleSize * 1.15 + titleSize * 0.2}" text-anchor="${anchor}" font-family="DejaVu Sans" font-size="${titleSize * 0.45}" fill="${art.ink}" opacity="0.85">${esc(sub)}</text>` : ''}
  <rect x="${w * 0.03}" y="${h - h * (layout === 'wide' ? 0.13 : 0.075)}" width="${w * 0.94}" height="${h * (layout === 'wide' ? 0.1 : 0.055)}" rx="${h * 0.02}" fill="#000" opacity="0.35"/>
  <text x="${w / 2}" y="${h - h * (layout === 'wide' ? 0.06 : 0.037)}" text-anchor="middle" font-family="DejaVu Sans" font-weight="bold" letter-spacing="2" font-size="${(layout === 'wide' ? h * 0.045 : w * 0.035)}" fill="#ffffff">${esc(kicker)}</text>
</svg>`;
}

async function write(name, svgText, w, h) {
  const buf = await sharp(Buffer.from(svgText)).resize(w, h).jpeg({ quality: 78, mozjpeg: true }).toBuffer();
  writeFileSync(join(out, name), buf);
  return buf.length;
}

let total = 0;
let n = 0;
const KICK = 'SAMPLE · CASA DEMO';
for (const b of DEMO_BOOKS) {
  total += await write(demoImageName('cover', b.slug), card({ w: 600, h: 600, art: b.art, title: b.title, sub: b.author, kicker: 'SAMPLE AUDIOBOOK · CASA DEMO', layout: 'square' }), 600, 600); n++;
}
for (const m of [...DEMO_MOVIES, ...DEMO_SERIES]) {
  total += await write(demoImageName('poster', m.slug), card({ w: 400, h: 600, art: m.art, title: m.title, sub: String(m.year), kicker: KICK }), 400, 600); n++;
  total += await write(demoImageName('backdrop', m.slug), card({ w: 780, h: 439, art: m.art, title: m.title, sub: String(m.year), kicker: KICK, layout: 'wide' }), 780, 439); n++;
}
for (const t of DEMO_TITLES.filter((x) => !x.library)) {
  const key = `t${t.tmdb}`;
  total += await write(demoImageName('poster', key), card({ w: 400, h: 600, art: t.art, title: t.title, sub: String(t.year), kicker: KICK }), 400, 600); n++;
  total += await write(demoImageName('backdrop', key), card({ w: 780, h: 439, art: t.art, title: t.title, sub: String(t.year), kicker: KICK, layout: 'wide' }), 780, 439); n++;
}
console.log(`${n} images, ${Math.round(total / 1024)} KB, in ${out}`);
