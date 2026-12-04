#!/usr/bin/env node
/*
 * ONE-TIME SEED of the Map's photo avatars from a directory of portraits.
 *
 *   node tools/seed-avatars.mjs <dir> [--data <dataDir>] [--people <people.yaml>] [--by <user>] [--dry-run]
 *
 * <dir> holds `{name}.jpg` (or .jpeg/.png/.webp), `name` being a person's key
 * or first name from people.yaml, case-insensitive (devon.jpg, Vida.png,
 * miley.jpg). Each is run through exactly the processing an upload gets
 * (src/avatars.ts: ring found and stripped, a 128 px face crop and a 256 px
 * portrait) and stored for that person with the map switched to it.
 *
 * An optional <dir>/focus.json places each map crop where the automatic one
 * would miss the face — { "<key>": { "x": -0.12, "y": -0.3, "r": 0.64 } },
 * offsets and radius in units of the inner circle's radius (Focus in
 * src/avatars.ts).
 *
 * A name that matches nobody is an ERROR and nothing is written: a photo
 * stored under a wrong key would sit on someone else's pin.
 *
 * THE PHOTOS NEVER GO IN THE REPO (it is public). Run it where the data dir
 * is, e.g. on the box, inside the image (tools/ is not baked in, so mount it):
 *
 *   cd /opt/casa && docker compose run --rm --no-deps \
 *     -v /opt/casa/tools:/app/tools:ro -v /root/avatar-sources:/src:ro \
 *     casa node tools/seed-avatars.mjs /src --data /data --people /app/config/people.yaml --by devon
 *
 * Needs `npm run build` first (it imports dist/avatars.js). The live server
 * picks the new rows up on its next read; no restart.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv) {
  const o = { dir: null, data: process.env.CASA_DATA || join(root, 'data'), people: process.env.CASA_PEOPLE_PATH || join(root, 'config', 'people.yaml'), by: 'seed', dry: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data') o.data = argv[++i];
    else if (a === '--people') o.people = argv[++i];
    else if (a === '--by') o.by = argv[++i];
    else if (a === '--dry-run') o.dry = true;
    else if (!a.startsWith('--') && !o.dir) o.dir = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!o.dir) throw new Error('usage: seed-avatars.mjs <dir> [--data <dataDir>] [--people <people.yaml>] [--by <user>] [--dry-run]');
  return o;
}

const EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);

/** file name → person key, by key or first name. Throws listing every name it cannot place. */
export function matchFiles(files, people) {
  const by = new Map();
  for (const p of people) {
    by.set(String(p.key).toLowerCase(), p.key);
    if (p.name) by.set(String(p.name).split(/\s+/)[0].toLowerCase(), p.key);
  }
  const out = [], bad = [], seen = new Map();
  for (const f of files) {
    if (!EXT.has(extname(f).toLowerCase())) continue;
    const name = basename(f, extname(f)).toLowerCase();
    const key = by.get(name);
    if (!key) { bad.push(`${f}: no person with key or first name "${name}"`); continue; }
    if (seen.has(key)) { bad.push(`${f}: ${key} already has ${seen.get(key)}`); continue; }
    seen.set(key, f);
    out.push({ file: f, key });
  }
  if (bad.length) throw new Error(`refusing to seed anything:\n  ${bad.join('\n  ')}`);
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const { loadPeople } = await import('../dist/people.js');
  const { Avatars, processPhoto, parseFocus } = await import('../dist/avatars.js');
  if (!existsSync(o.people)) throw new Error(`no people config at ${o.people}`);
  const people = loadPeople(o.people);
  if (!people.length) throw new Error(`no people in ${o.people}`);
  const plan = matchFiles(readdirSync(o.dir).sort(), people);
  if (!plan.length) throw new Error(`no {name}.jpg/.png/.webp files in ${o.dir}`);
  const focusPath = join(o.dir, 'focus.json');
  const focusAll = existsSync(focusPath) ? JSON.parse(readFileSync(focusPath, 'utf8')) : {};
  for (const k of Object.keys(focusAll)) {
    if (!people.some((p) => p.key === k)) throw new Error(`focus.json names "${k}", who is not in ${o.people}`);
    if (!parseFocus(focusAll[k])) throw new Error(`focus.json: "${k}" must be { x, y, r } numbers in -1..1, r > 0`);
  }
  const store = o.dry ? null : new Avatars(o.data);
  for (const { file, key } of plan) {
    const buf = readFileSync(join(o.dir, file));
    const focus = parseFocus(focusAll[key]);
    if (store) {
      const { meta, frame } = await store.put(key, buf, o.by, focus);
      console.log(`${key.padEnd(10)} ← ${file}  ${frame.kind}${frame.kind === 'ring' ? ` (ring ${Math.round(frame.ringT)} px stripped)` : ''}${focus ? ' focus.json' : ''}  v=${meta.v}`);
    } else {
      const { map, full, frame } = await processPhoto(buf, focus);
      console.log(`${key.padEnd(10)} ← ${file}  ${frame.kind}  map ${map.length} B, full ${full.length} B  (dry run, nothing stored)`);
    }
  }
  store?.close();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`seed-avatars: ${e.message}`); process.exit(1); });
}
