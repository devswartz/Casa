/*
 * Step 0 of the toll-route build: read the published toll tables into rates.json.
 *   node tools/toll/rates.mjs <work dir> <out rates.json>
 * Downloads the official pages listed in SOURCES (tools/toll/README.md), needs
 * `pdftotext`. Every price keeps its source and the dates it is good for. A table
 * that does not parse exactly stops the build: no price is guessed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SOURCES = {
  il26: { file: 'istha.html', name: 'Illinois Tollway: toll rates', url: 'https://agency.illinoistollway.com/toll-rates' },
  il27: { file: 'istha27.pdf', name: 'Illinois Tollway: 2027 toll rates', url: 'https://agency.illinoistollway.com/documents/d/guest/2027-auto-truck-rates_web_1126' },
  sky: { file: 'skyway.html', name: 'Chicago Skyway: toll information', url: 'https://www.chicagoskyway.org/toll-information/' },
  ...Object.fromEntries([2026, 2027, 2028].map((y) => [`oh${y % 100}`, { file: `ohio${y % 100}.pdf`, name: `Ohio Turnpike: ${y} schedule of tolls`, url: `https://www.ohioturnpike.org/docs/default-source/schedule-of-tolls/new-toll-system/${y}-schedule-of-tolls---new-toll-system.pdf` }])),
};
const cents = (s) => { const n = Math.round(Number(String(s).replace(/[$,]/g, '')) * 100); if (!Number.isInteger(n) || n < 0) throw new Error(`not a price: ${s}`); return n; };

/** Two rows can share a plaza number with different prices; EB/WB in the name tells them apart. */
const variant = (number, name) => {
  if (number === '3') return /Eastbound|EB/.test(name) ? '3E' : /Westbound|WB/.test(name) ? '3W' : null;
  if (number === '6') return /EB (Exit|Off)/.test(name) ? '6A' : /EB (Entrance|On)/.test(name) ? '6B' : null;
  return number;
};
const put = (out, number, name, price) => {
  const key = variant(number, name);
  if (!key) throw new Error(`plaza ${number}: cannot tell which ramp "${name}" is`);
  const had = out[key];
  if (had && (had.tag !== price.tag || had.plate !== price.plate)) throw new Error(`plaza ${key} has two prices`);
  out[key] ??= { name, ...price };
};

/** The rates page carries its table as JSON inside a script (quotes escaped). */
export function parseIllinoisPage(html) {
  const out = {}, t = html.replaceAll('\\"', '"').replaceAll("\\'", "'");
  for (const m of t.matchAll(/"name":"([^"]*)","number":"([^"]*)","autoRates":\{"ipass":"([^"]*)","payOnline":"([^"]*)"\}/g)) put(out, m[2], m[1], { tag: cents(m[3]), plate: cents(m[4]) });
  return out;
}
/** The 2027 sheet, as `pdftotext -layout` prints it: three rows per plaza. */
export function parseIllinoisSheet(text) {
  const out = {}; const L = text.split('\n'); let from = 0;
  for (let i = 0; i < L.length; i++) {
    const m = /^(.*?)\s(\d{1,3}[AB]?)\s+Pay By Plate\s+\$([\d.]+)/.exec(L[i]);
    if (!m) continue;
    const near = (d, label) => { for (let j = i + d; Math.abs(j - i) <= 3; j += d) { const r = new RegExp(`^(.*?)${label}\\s+\\$([\\d.]+)`).exec(L[j] ?? ''); if (r) return [j, r[1], r[2]]; } throw new Error(`plaza ${m[2]}: no ${label} row`); };
    const a = near(-1, 'I-PASS'), b = near(1, 'Invoice');
    const name = [a[1], ...L.slice(a[0] + 1, i).map((x) => x), m[1], ...L.slice(i + 1, b[0]), b[1]].map((x) => x.trim()).filter(Boolean).join(' ').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
    if (a[0] < from) throw new Error(`plaza ${m[2]}: rows overlap`);
    from = b[0];
    put(out, m[2], name, { tag: cents(a[2]), plate: cents(m[3]), invoice: cents(b[2]) });
  }
  return out;
}
/** Two axles, both columns (peak and off-peak must agree). */
export function parseSkyway(html) {
  const t = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, '\n').replace(/&[a-z#0-9]+;/g, ' ').split('\n').map((s) => s.trim()).filter(Boolean);
  const two = []; for (let i = 0; i < t.length; i++) if (t[i] === '2' && /^\$/.test(t[i + 1] ?? '')) { if (t[i + 1] !== t[i + 2]) throw new Error('Skyway: peak and off-peak differ for two axles'); two.push(cents(t[i + 1])); }
  const eff = t.map((s) => /^Effective (\w+ \d+, \d{4})/.exec(s)?.[1]).find(Boolean);
  if (two.length !== 2 || !eff) throw new Error('Skyway: the page layout changed');
  return { now: two[0], next: two[1], nextFrom: new Date(`${eff} UTC`).toISOString().slice(0, 10) };
}
/** One Ohio class-1 table: every pair of plazas, checked against its mirror image. */
export function parseOhio(text, method, year) {
  const L = text.split('\n'); const i = L.findIndex((l) => l.includes(`– ${method} CLASS 1`));
  if (i < 0 || !L.slice(i, i + 3).some((l) => l.includes(`JANUARY 1, ${year}`))) throw new Error(`Ohio ${year}: no ${method} class 1 table`);
  const h = L.slice(i, i + 9).find((l) => /Interchange\s+MP/.test(l)); const mps = h.match(/\d+/g).slice(1).map(Number);
  const pairs = {}, rows = {};
  for (const l of L.slice(i, i + 40)) {
    const m = /^\s*\D*?\s(\d{2,3})\s{2,}(.*?)\s(\d{2,3})\s*$/.exec(l); if (!m || m[1] !== m[3] || /^\s*MP/.test(l)) continue;
    const vals = m[2].trim().split(/\s+/); const a = Number(m[1]);
    if (vals.length !== mps.length - 1) throw new Error(`Ohio ${year}: row ${a} has ${vals.length} prices`);
    rows[a] = vals; mps.filter((b) => b !== a).forEach((b, k) => { pairs[`${a}-${b}`] = vals[k] === 'N/A' ? null : cents(vals[k]); });
  }
  if (Object.keys(rows).length !== mps.length || mps.length !== 22) throw new Error(`Ohio ${year}: ${Object.keys(rows).length} rows of ${mps.length}`);
  for (const [k, v] of Object.entries(pairs)) { const [a, b] = k.split('-'); if (pairs[`${b}-${a}`] !== v) throw new Error(`Ohio ${year}: ${k} differs from its reverse`); }
  const flat = L.slice(i, i + 45).join('\n'); const g = (n) => cents(new RegExp(`${n} Barrier\\s+([\\d.]+)`).exec(flat)[1]);
  return { pairs, 4: g('Westgate'), 239: g('Eastgate') };
}

export function buildRates(read, today) {
  const text = (id) => read(SOURCES[id].file);
  const point = {}; const add = (key, name, p) => { (point[key] ??= { name, prices: [] }).prices.push(p); };
  const a = parseIllinoisPage(text('il26')), b = parseIllinoisSheet(text('il27'));
  if (Object.keys(a).length < 88 || Object.keys(b).length < 88) throw new Error(`Illinois: only ${Object.keys(a).length} and ${Object.keys(b).length} plazas read`);
  for (const [k, v] of Object.entries(a)) add(`il:${k}`, v.name, { from: today < '2027-01-01' ? today : '2026-12-22', to: '2026-12-31', tag: v.tag, cash: v.plate, src: 'il26' });
  for (const [k, v] of Object.entries(b)) add(`il:${k}`, a[k]?.name ?? v.name, { from: '2027-01-01', to: '2028-12-31', tag: v.tag, cash: v.plate, invoice: v.invoice, src: 'il27' });
  const s = parseSkyway(text('sky')); const last = new Date(Date.parse(s.nextFrom) - 864e5).toISOString().slice(0, 10);
  add('sky', 'Chicago Skyway', { from: `${last.slice(0, 4)}-01-01`, to: last, tag: s.now, cash: s.now, src: 'sky' });
  add('sky', 'Chicago Skyway', { from: s.nextFrom, to: `${s.nextFrom.slice(0, 4)}-12-31`, tag: s.next, cash: s.next, src: 'sky' });
  const tables = [];
  for (const y of [2026, 2027, 2028]) {
    const id = `oh${y % 100}`, t = text(id), tag = parseOhio(t, 'E-ZPass', y), cash = parseOhio(t, 'Cash/Credit Card', y), d = { from: `${y}-01-01`, to: `${y}-12-31`, src: id };
    tables.push({ ...d, tag: tag.pairs, cash: cash.pairs });
    add('oh:4', 'Westgate', { ...d, tag: tag[4], cash: cash[4] }); add('oh:239', 'Eastgate', { ...d, tag: tag[239], cash: cash[239] });
  }
  return { version: 1, read: today, sources: Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, { name: v.name, url: v.url }])), point, ticket: { oh: { name: 'Ohio Turnpike', tables } } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , work, out] = process.argv;
  if (!work || !out) { console.error('usage: rates.mjs <work dir> <out rates.json>'); process.exit(2); }
  mkdirSync(work, { recursive: true });
  await Promise.all(Object.values(SOURCES).map(async (s) => {
    const f = join(work, s.file); if (existsSync(f)) return;
    const r = await fetch(s.url, { headers: { 'user-agent': 'Mozilla/5.0 (toll rate reader)' }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`${s.url}: ${r.status}`);
    writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  }));
  const read = (f) => (f.endsWith('.pdf') ? execFileSync('pdftotext', ['-layout', join(work, f), '-'], { encoding: 'utf8', maxBuffer: 1 << 26 }) : readFileSync(join(work, f), 'utf8'));
  const today = new Date().toISOString().slice(0, 10);
  const r = buildRates(read, today);
  writeFileSync(out, JSON.stringify(r, null, 1));
  console.log(`${Object.keys(r.point).length} toll points, ${r.ticket.oh.tables.length} Ohio tables -> ${out}`);
  const both = Object.entries(r.point).filter(([k, v]) => k.startsWith('il:') && v.prices.length < 2).map(([k]) => k);
  if (both.length) console.log(`only one year's price: ${both.join(', ')}`);
}
