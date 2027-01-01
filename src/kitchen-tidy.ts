/**
 * One-off cleanup of the catalogue and the open list (docs/kitchen.md
 * "Cleaning up older names"): what was stored before names were made plain
 * goes through the same rules and the same merge code as new things do.
 *
 *   node dist/kitchen-tidy.js [--data DIR]           show what would change
 *   node dist/kitchen-tidy.js [--data DIR] --apply   do it
 *
 * Without --apply the database is only read: the work is done on a copy in
 * memory. With it, everything happens in one transaction. Running it again
 * changes nothing. Ticked rows, rows kept as typed by choice and recipes are
 * never touched; names that only look alike are listed for a person.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nameKey, plainLine, plainName } from './kitchen.js';
import { KitchenCatalog, similarity } from './kitchen-catalog.js';

export interface TidyReport {
  /** Catalogue items: renamed to their plain name, or merged into the item that has it. */
  items: Array<{ from: string; to: string; merged: boolean }>;
  /** Open list rows: `folded` ones went into a row of the same thing on the same list. */
  rows: Array<{ id: number; store: string | null; from: string; to: string; folded: boolean }>;
  /** Left for a person. */
  left: string[];
}

/** How alike two item names must be to be listed for a person. */
const ALIKE = 0.6;
const USER = 'cleanup';

export function tidy(db: Database.Database): TidyReport {
  return db.transaction(() => {
    const cat = new KitchenCatalog(db);
    const out: TidyReport = { items: [], rows: [], left: [] };
    const open = () => db.prepare('SELECT r.*, s.name AS store FROM kitchen_shopping r LEFT JOIN kitchen_stores s ON s.id = r.store_id WHERE r.checked = 0 ORDER BY r.id DESC').all() as any[];
    const before = open();
    const lastEvent = (db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM kitchen_shopping_events').get() as { n: number }).n;

    for (const { id } of cat.items()) {
      const it = cat.item(id);
      if (!it) continue;
      const plain = plainName(it.name).name;
      const stale = it.name_key !== nameKey(it.name);
      if (plain.toLowerCase() === it.name.toLowerCase() && !stale) continue;
      const other = cat.itemByKey(nameKey(plain));
      if (other && other.id !== id) { cat.mergeItems(id, other.id, USER); out.items.push({ from: it.name, to: other.name, merged: true }); }
      else {
        cat.patchItem(id, { name: plain }, USER);
        // Stored under a key that had lost its size: "trash bags" must not stay a name of the large ones.
        if (stale) cat.removeAlias(id, it.name_key);
        out.items.push({ from: it.name, to: plain, merged: false });
      }
    }

    for (const { id } of cat.items()) cat.settle(id, USER);
    for (const { id } of before) {
      const r = db.prepare("SELECT * FROM kitchen_shopping WHERE id = ? AND checked = 0 AND match_state IN ('unmatched', 'suggested')").get(id) as any;
      if (!r) continue;
      // A row whose words say nothing new keeps its suggestion.
      if (cat.resolve(r.name, r.unit).state === 'exact' || plainLine(r).name !== r.name) cat.rematch(id, USER);
      else cat.foldSame(id, USER);
    }

    const into = new Map<number, number>();
    for (const e of db.prepare("SELECT shopping_id, detail FROM kitchen_shopping_events WHERE id > ? AND kind = 'merged'").all(lastEvent) as any[]) into.set(JSON.parse(e.detail).from, e.shopping_id);
    const after = new Map(open().map((r) => [r.id as number, r]));
    for (const b of before) {
      let id: number = b.id;
      while (!after.has(id) && into.has(id)) id = into.get(id)!;
      const now = after.get(id);
      if (!now) throw new Error(`Row ${b.id} ("${b.name}") would be lost, so nothing was changed.`);
      if (id !== b.id || now.name !== b.name) out.rows.push({ id: b.id, store: b.store, from: b.name, to: now.name, folded: id !== b.id });
    }

    const items = cat.items();
    items.forEach((a, n) => {
      for (const b of items.slice(n + 1)) {
        if (similarity(nameKey(a.name), nameKey(b.name)) >= ALIKE) out.left.push(`catalogue: "${a.name}" and "${b.name}" look alike; merge them only if they are the same thing to buy`);
      }
    });
    for (const r of after.values()) {
      if (r.match_state === 'free') out.left.push(`list: "${r.name}" is kept as typed by choice`);
      else if (r.match_state !== 'matched') out.left.push(`list: "${r.name}" has no sure match; it is asked about on the list`);
    }
    return out;
  }).immediate();
}

/** What `tidy` would do, worked out on a copy in memory; the file is only read. */
export function tidyPreview(file: string): TidyReport {
  const src = new Database(file, { readonly: true, fileMustExist: true });
  let image: Buffer;
  try { image = src.serialize(); } finally { src.close(); }
  // A copy of a write-ahead-log database has no log file of its own: mark it as an ordinary one.
  image[18] = 1; image[19] = 1;
  const db = new Database(image);
  try { return tidy(db); } finally { db.close(); }
}

export function tidyText(r: TidyReport, applied: boolean): string {
  const list = (title: string, lines: string[]) => `${title} (${lines.length})\n${lines.map((l) => `  ${l}`).join('\n') || '  none'}`;
  return [
    applied ? 'Done:' : 'Dry run, nothing was changed. With --apply:',
    list('Catalogue items', r.items.map((i) => `${i.from} -> ${i.to}${i.merged ? ' (merged)' : ''}`)),
    list('Open list rows', r.rows.map((i) => `${i.from} -> ${i.to}  [${i.store ?? 'Anywhere'}]${i.folded ? ' (amounts added to the row there)' : ''}`)),
    list('Left for a person', r.left),
  ].join('\n\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--data');
  const file = join(at >= 0 ? args[at + 1] ?? '' : process.env.CASA_DATA ?? '/data', 'casa.db');
  const unknown = args.filter((a, n) => a !== '--apply' && a !== '--data' && !(at >= 0 && n === at + 1));
  if (unknown.length) { console.error(`Unknown option: ${unknown.join(' ')}`); process.exit(2); }
  if (args.includes('--apply')) {
    const db = new Database(file, { fileMustExist: true });
    try { console.log(tidyText(tidy(db), true)); } finally { db.close(); }
  } else console.log(tidyText(tidyPreview(file), false));
}
