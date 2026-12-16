/**
 * The Alexa list as a THIN two-way mirror of Casa's shopping list
 * (docs/kitchen.md "Alexa mirror"). Casa is the source of truth and holds
 * every detail; Alexa holds only each open item's name.
 *
 *   Casa → Alexa  an open Casa item appears on Alexa (its name only); a
 *                 check, uncheck, rename or delete in Casa follows.
 *   Alexa → Casa  an item said to Alexa becomes a Casa item (origin alexa,
 *                 matched like any other); checking it off on Alexa checks it
 *                 in Casa; deleting it on Alexa deletes it in Casa.
 *
 * It is STATE-based, not event-based: each sync reads Alexa's whole list
 * through Home Assistant (websocket todo/item/list) and compares it with a
 * small table of links (Alexa uid ↔ Casa row + the status both last agreed
 * on). So duplicate or lost HA events change nothing, and a sync can run any
 * time. Three-way rule per link: whichever side moved away from the agreed
 * status wins (Alexa first if both moved).
 *
 * Echo loops: an item Casa adds is remembered as "pending" by its name until
 * it shows up on Alexa with a uid, and then linked, never imported back.
 *
 * The ~100-item window: Alexa's list as HA sees it holds about 100 items,
 * newest first, completed ones included. An item missing from a FULL list
 * may only have scrolled out, so absence is trusted only when the list is
 * below the window (minus a margin). Otherwise it is shown as "not seen on
 * Alexa" and nothing is deleted. Casa removes the items it deletes or clears
 * from Alexa, which keeps the window clear.
 *
 * If Home Assistant cannot be read, nothing happens and the status says why.
 */
import type Database from 'better-sqlite3';
import { nameKey, parseIngredientLine, type Kitchen } from './kitchen.js';
import { stripAmount, type KitchenCatalog } from './kitchen-catalog.js';

export interface AlexaItem { uid: string; summary: string; status: 'needs_action' | 'completed' }
export interface MirrorRow {
  id: number; uid: string | null; summary: string; shopping_id: number | null;
  base: 'needs_action' | 'completed'; origin: 'casa' | 'alexa' | 'history';
  created_at: string; missing_since: string | null;
}
export interface CasaRow { id: number; name: string; checked: boolean }

export type Action =
  | { kind: 'casa_check'; shopping_id: number; checked: boolean }
  | { kind: 'casa_rename'; shopping_id: number; name: string }
  | { kind: 'casa_remove'; shopping_id: number }
  | { kind: 'casa_add'; name: string; uid: string }
  | { kind: 'alexa_add'; shopping_id: number; summary: string }
  | { kind: 'alexa_status'; uid: string; status: 'needs_action' | 'completed' }
  | { kind: 'alexa_rename'; uid: string; summary: string }
  | { kind: 'alexa_remove'; uid: string }
  | { kind: 'link'; row_id: number; uid: string; summary: string }
  | { kind: 'link_new'; uid: string; shopping_id: number; summary: string; base: 'needs_action' | 'completed' }
  | { kind: 'history'; uid: string; summary: string }
  | { kind: 'row_update'; row_id: number; base?: 'needs_action' | 'completed'; summary?: string; missing_since?: string | null }
  | { kind: 'row_drop'; row_id: number };

export interface PlanInput {
  alexa: AlexaItem[];
  rows: MirrorRow[];
  casa: CasaRow[];
  now: number;
  /** How many items Alexa's list shows at most (HA's window). */
  window?: number;
  /** Absence is trusted only below window − margin. */
  margin?: number;
}

export const WINDOW = 100;
export const MARGIN = 5;
/** A Casa add not seen on Alexa after this is shown as unconfirmed; after a day it is retried. */
export const PENDING_WARN_MS = 10 * 60_000;
export const PENDING_DROP_MS = 24 * 3600_000;

const key = (s: string) => nameKey(stripAmount(s));

/**
 * What to do to bring Casa and Alexa together. Pure: the caller applies the
 * actions in order (links before adds).
 */
export function planAlexaSync(input: PlanInput): { actions: Action[]; trusted: boolean; unconfirmed: number; missing: number } {
  const { alexa, rows, casa, now } = input;
  const window = input.window ?? WINDOW;
  const trusted = alexa.length < window - (input.margin ?? MARGIN);
  const byUid = new Map(alexa.map((a) => [a.uid, a]));
  const casaById = new Map(casa.map((c) => [c.id, c]));
  const claimed = new Set<string>(rows.filter((r) => r.uid).map((r) => r.uid!));
  const linkedCasa = new Set<number>();
  const actions: Action[] = [];
  let unconfirmed = 0; let missing = 0;
  const iso = new Date(now).toISOString();

  // 1. Linked rows.
  for (const r of rows) {
    if (!r.uid) continue;
    const a = byUid.get(r.uid);
    if (r.origin === 'history') {
      if (!a) actions.push({ kind: 'row_drop', row_id: r.id });
      else if (a.status === 'needs_action') {
        // Re-opened on Alexa: it is wanted again.
        actions.push({ kind: 'row_drop', row_id: r.id });
        claimed.delete(r.uid);
      }
      continue;
    }
    const c = r.shopping_id !== null ? casaById.get(r.shopping_id) : undefined;
    if (c) linkedCasa.add(c.id);
    if (!c) {
      // Deleted (or cleared) in Casa: delete on Alexa too.
      if (a) actions.push({ kind: 'alexa_remove', uid: r.uid });
      actions.push({ kind: 'row_drop', row_id: r.id });
      continue;
    }
    if (!a) {
      if (!trusted) {
        missing++;
        if (!r.missing_since) actions.push({ kind: 'row_update', row_id: r.id, missing_since: iso });
        continue;
      }
      // Deleted on Alexa. An open item goes in Casa too; a checked one stays in Casa's done list.
      if (!c.checked && r.base === 'needs_action') actions.push({ kind: 'casa_remove', shopping_id: c.id });
      actions.push({ kind: 'row_drop', row_id: r.id });
      continue;
    }
    const upd: { base?: 'needs_action' | 'completed'; summary?: string; missing_since?: string | null } = {};
    if (r.missing_since) upd.missing_since = null;
    const casaStatus = c.checked ? 'completed' : 'needs_action';
    if (a.status !== r.base) {
      if (casaStatus !== a.status) actions.push({ kind: 'casa_check', shopping_id: c.id, checked: a.status === 'completed' });
      upd.base = a.status;
    } else if (casaStatus !== r.base) {
      actions.push({ kind: 'alexa_status', uid: r.uid, status: casaStatus });
      upd.base = casaStatus;
    }
    if (key(a.summary) !== key(r.summary)) {
      // Renamed on Alexa ("milk" → "oat milk").
      if (key(a.summary) && key(a.summary) !== key(c.name)) actions.push({ kind: 'casa_rename', shopping_id: c.id, name: stripAmount(a.summary) });
      upd.summary = a.summary;
    } else if (key(c.name) !== key(r.summary)) {
      actions.push({ kind: 'alexa_rename', uid: r.uid, summary: c.name });
      upd.summary = c.name;
    }
    if (Object.keys(upd).length) actions.push({ kind: 'row_update', row_id: r.id, ...upd });
  }

  // 2. Pending Casa adds: link to the Alexa item that appeared with their name.
  const fresh = alexa.filter((a) => !claimed.has(a.uid));
  const taken = new Set<string>();
  for (const r of rows) {
    if (r.uid) continue;
    const c = r.shopping_id !== null ? casaById.get(r.shopping_id) : undefined;
    const hit = fresh.find((a) => !taken.has(a.uid) && a.status === 'needs_action' && key(a.summary) === key(r.summary));
    if (hit) {
      taken.add(hit.uid);
      if (!c) { actions.push({ kind: 'alexa_remove', uid: hit.uid }, { kind: 'row_drop', row_id: r.id }); continue; }
      linkedCasa.add(c.id);
      actions.push({ kind: 'link', row_id: r.id, uid: hit.uid, summary: hit.summary });
      if (c.checked) actions.push({ kind: 'alexa_status', uid: hit.uid, status: 'completed' }, { kind: 'row_update', row_id: r.id, base: 'completed' });
      continue;
    }
    const age = now - Date.parse(r.created_at);
    if (age > PENDING_DROP_MS) { actions.push({ kind: 'row_drop', row_id: r.id }); continue; }
    if (c) { linkedCasa.add(c.id); if (age > PENDING_WARN_MS) unconfirmed++; }
  }

  // 3. Alexa items Casa does not know.
  for (const a of fresh) {
    if (taken.has(a.uid)) continue;
    if (a.status === 'completed') { actions.push({ kind: 'history', uid: a.uid, summary: a.summary }); continue; }
    const same = casa.find((c) => !c.checked && !linkedCasa.has(c.id) && key(c.name) === key(a.summary));
    if (same) { linkedCasa.add(same.id); actions.push({ kind: 'link_new', uid: a.uid, shopping_id: same.id, summary: a.summary, base: 'needs_action' }); continue; }
    actions.push({ kind: 'casa_add', name: stripAmount(a.summary) || a.summary, uid: a.uid });
  }

  // 4. Open Casa items Alexa does not have yet.
  for (const c of casa) {
    if (c.checked || linkedCasa.has(c.id)) continue;
    actions.push({ kind: 'alexa_add', shopping_id: c.id, summary: c.name });
  }
  return { actions, trusted, unconfirmed, missing };
}

/* ------------------------------------------------------------- runner */

export interface MirrorDeps {
  entity: string;
  /** Alexa's list now, or null when Home Assistant could not be asked. */
  list: () => Promise<AlexaItem[] | null>;
  call: (domain: string, service: string, data: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
}

/** What the Casa list must do for the mirror; Kitchen + catalogue implement it. */
export interface MirrorList {
  rows: () => CasaRow[];
  check: (id: number, checked: boolean) => void;
  rename: (id: number, name: string) => void;
  remove: (id: number) => void;
  add: (name: string) => number;
}

export interface MirrorStatus {
  on: boolean; ok: boolean | null; at: string | null; error: string | null;
  alexa_items: number | null; trusted: boolean | null; unconfirmed: number; missing: number;
  last: { pushed: number; pulled: number; checked: number; removed: number } | null;
}

export class AlexaMirror {
  private running: Promise<MirrorStatus> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private status: MirrorStatus = { on: false, ok: null, at: null, error: null, alexa_items: null, trusted: null, unconfirmed: 0, missing: 0, last: null };

  constructor(private readonly db: Database.Database, private readonly deps: MirrorDeps, private readonly list: MirrorList,
    private readonly enabled: () => boolean, private readonly clock: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS kitchen_alexa_mirror (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity TEXT NOT NULL, uid TEXT, summary TEXT NOT NULL, shopping_id INTEGER,
      base TEXT NOT NULL DEFAULT 'needs_action', origin TEXT NOT NULL,
      created_at TEXT NOT NULL, linked_at TEXT, last_seen_at TEXT, missing_since TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS kitchen_alexa_mirror_uid ON kitchen_alexa_mirror(entity, uid);`);
  }

  state(): MirrorStatus { return { ...this.status, on: this.enabled() }; }

  /** Ask for a sync soon (debounced): after a Casa change or an HA state event. */
  poke(delayMs = 2000) {
    if (!this.enabled()) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.sync(); }, delayMs);
    this.timer.unref?.();
  }

  /** One sync; a call while one runs queues exactly one more. */
  sync(): Promise<MirrorStatus> {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.run().finally(() => {
      this.running = null;
      if (this.again) { this.again = false; void this.sync(); }
    });
    return this.running;
  }

  private rows(): MirrorRow[] {
    return this.db.prepare('SELECT id, uid, summary, shopping_id, base, origin, created_at, missing_since FROM kitchen_alexa_mirror WHERE entity = ?').all(this.deps.entity) as MirrorRow[];
  }

  private async run(): Promise<MirrorStatus> {
    const at = new Date(this.clock()).toISOString();
    if (!this.enabled()) { this.status = { ...this.status, on: false }; return this.state(); }
    const alexa = await this.deps.list().catch(() => null);
    if (!alexa) {
      this.status = { ...this.status, ok: false, at, error: "Home Assistant did not answer with Alexa's list, so nothing was changed." };
      return this.state();
    }
    const plan = planAlexaSync({ alexa, rows: this.rows(), casa: this.list.rows(), now: this.clock() });
    const db = this.db; const entity = this.deps.entity;
    const counts = { pushed: 0, pulled: 0, checked: 0, removed: 0 };
    const errors: string[] = [];
    const ha = async (service: string, data: Record<string, unknown>) => {
      const r = await this.deps.call('todo', service, { entity_id: entity, ...data }).catch((e) => ({ status: 0, body: String(e) }));
      if (r.status < 200 || r.status >= 300) { errors.push(`${service} answered ${r.status || 'nothing'}`); return false; }
      return true;
    };
    for (const a of plan.actions) {
      switch (a.kind) {
        case 'casa_check': this.list.check(a.shopping_id, a.checked); counts.checked++; break;
        case 'casa_rename': this.list.rename(a.shopping_id, a.name); break;
        case 'casa_remove': this.list.remove(a.shopping_id); counts.removed++; break;
        case 'casa_add': {
          const id = this.list.add(a.name);
          db.prepare("INSERT OR IGNORE INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at, linked_at, last_seen_at) VALUES (?, ?, ?, ?, 'needs_action', 'alexa', ?, ?, ?)")
            .run(entity, a.uid, a.name, id, at, at, at);
          counts.pulled++;
          break;
        }
        case 'alexa_add':
          if (await ha('add_item', { item: a.summary })) {
            db.prepare("INSERT INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at) VALUES (?, NULL, ?, ?, 'needs_action', 'casa', ?)").run(entity, a.summary, a.shopping_id, at);
            counts.pushed++;
          }
          break;
        case 'alexa_status': await ha('update_item', { item: a.uid, status: a.status }); break;
        case 'alexa_rename': await ha('update_item', { item: a.uid, rename: a.summary }); break;
        case 'alexa_remove': if (await ha('remove_item', { item: a.uid })) counts.removed++; break;
        case 'link': db.prepare('UPDATE kitchen_alexa_mirror SET uid = ?, summary = ?, linked_at = ?, last_seen_at = ? WHERE id = ?').run(a.uid, a.summary, at, at, a.row_id); break;
        case 'link_new':
          db.prepare("INSERT OR IGNORE INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at, linked_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 'casa', ?, ?, ?)")
            .run(entity, a.uid, a.summary, a.shopping_id, a.base, at, at, at);
          break;
        case 'history':
          db.prepare("INSERT OR IGNORE INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at, last_seen_at) VALUES (?, ?, ?, NULL, 'completed', 'history', ?, ?)")
            .run(entity, a.uid, a.summary, at, at);
          break;
        case 'row_update': {
          const sets: string[] = ['last_seen_at = ?']; const vals: unknown[] = [at];
          if (a.base) { sets.push('base = ?'); vals.push(a.base); }
          if (a.summary !== undefined) { sets.push('summary = ?'); vals.push(a.summary); }
          if (a.missing_since !== undefined) { sets.push('missing_since = ?'); vals.push(a.missing_since); }
          db.prepare(`UPDATE kitchen_alexa_mirror SET ${sets.join(', ')} WHERE id = ?`).run(...vals, a.row_id);
          break;
        }
        case 'row_drop': db.prepare('DELETE FROM kitchen_alexa_mirror WHERE id = ?').run(a.row_id); break;
      }
    }
    this.status = {
      on: true, ok: errors.length === 0, at, error: errors.length ? `Home Assistant refused ${errors.length} change(s): ${[...new Set(errors)].join('; ')}` : null,
      alexa_items: alexa.length, trusted: plan.trusted, unconfirmed: plan.unconfirmed, missing: plan.missing, last: counts,
    };
    return this.state();
  }
}

/** Read Alexa's list through HA's websocket (`todo/item/list`); null when HA does not answer. */
export async function readTodo(request: <T>(type: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<T | null>, entity: string): Promise<AlexaItem[] | null> {
  const r = await request<{ items?: Array<{ uid?: unknown; summary?: unknown; status?: unknown }> }>('todo/item/list', { entity_id: entity }, 15_000);
  if (!r || !Array.isArray(r.items)) return null;
  const out: AlexaItem[] = [];
  for (const i of r.items) {
    if (typeof i.uid !== 'string' || !i.uid || typeof i.summary !== 'string') return null; // not the shape we act on
    out.push({ uid: i.uid, summary: i.summary, status: i.status === 'completed' ? 'completed' : 'needs_action' });
  }
  return out;
}

/**
 * The Casa side of the mirror over Kitchen + catalogue. Every change is a
 * history event with actor "alexa" and origin alexa, so a row shows that
 * Alexa added, checked or removed it. `added` gets rows still unmatched.
 */
export function kitchenMirrorList(kitchen: Kitchen, catalog: KitchenCatalog, added: (unmatched: number[]) => void): MirrorList {
  return {
    rows: () => kitchen.shopping().map((i) => ({ id: i.id, name: i.name, checked: i.checked })),
    check: (id, checked) => {
      if (kitchen.patchItem(id, { checked }, 'alexa')) catalog.event(id, 'alexa', 'alexa', 'checked', { checked });
      if (!checked) catalog.assign(id);
    },
    rename: (id, name) => {
      const before = kitchen.getItem(id);
      if (!before || !kitchen.patchItem(id, { name }, 'alexa')) return;
      catalog.event(id, 'alexa', 'alexa', 'edited', { field: 'name', from: before.name, to: name });
      if (!catalog.rematch(id, 'alexa')) added([id]);
    },
    remove: (id) => {
      const it = kitchen.getItem(id);
      if (kitchen.removeItem(id)) catalog.event(id, 'alexa', 'alexa', 'removed', { name: it?.name ?? null });
    },
    add: (text) => {
      // Never merged into another row: each Alexa item is one Casa row, so links stay one to one.
      const i = parseIngredientLine(text.slice(0, 200));
      const id = kitchen.insertRow({ name: i.name || text.slice(0, 200), qty: i.qty_max ?? i.qty, unit: i.unit, note: i.note }, 'alexa');
      const unmatched = catalog.afterAdd('alexa', 'alexa');
      if (unmatched.length) added(unmatched);
      return id;
    },
  };
}
