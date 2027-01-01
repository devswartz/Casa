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
 * The ~100-item window: Alexa's list as HA sees it holds at most 100 items,
 * most recent first, ticked ones mixed in with open ones (seen live
 * 2026-12-17: 96 ticked + 4 open = exactly 100). An item missing from a FULL
 * read may only have scrolled out, so absence is trusted only when the read
 * is below the window (minus a margin); otherwise nothing is deleted.
 *
 * Housekeeping keeps the window for open items: a ticked Alexa item that
 * Casa already reflects (a linked row both sides agree is ticked, or a ticked
 * item Casa recorded as history on an EARLIER sync) is removed from Alexa
 * after a grace period (DONE_GRACE_MS), or at once while the read is full.
 * The Casa row stays ticked in Casa's done list. So ticked items never fill
 * the window, and the guard only stays tripped when the OPEN list alone
 * reaches the cap. An item never reflected in Casa is never removed.
 *
 * Several lists: the plain Alexa list (CASA_KITCHEN_ALEXA_TODO) plus any
 * number of store lists (CASA_KITCHEN_ALEXA_LISTS, "Costco=todo.…"). A store
 * list mirrors exactly the Casa rows at its store, and what is said to it
 * goes to that store. The plain list mirrors everything else; what was said
 * to it stays on it, wherever Casa then puts the item. One AlexaMirror per
 * list, each with its own links; AlexaMirrors runs them one after another.
 *
 * Always on while an entity is named. If Home Assistant cannot be read,
 * nothing happens and the status says why.
 */
import type Database from 'better-sqlite3';
import { nameKey, parseIngredientLine, type Kitchen, type ShoppingItem } from './kitchen.js';
import { stripAmount, type KitchenCatalog } from './kitchen-catalog.js';

export interface AlexaItem { uid: string; summary: string; status: 'needs_action' | 'completed' }
export interface MirrorRow {
  id: number; uid: string | null; summary: string; shopping_id: number | null;
  base: 'needs_action' | 'completed'; origin: 'casa' | 'alexa' | 'history';
  created_at: string; missing_since: string | null;
  /** When both sides last agreed the item is ticked (null: open, or recorded before this column). */
  done_at?: string | null;
  /** What Alexa showed when Casa last renamed it there; an echo of it is not a change made in Alexa. */
  renamed_from?: string | null;
}
export interface CasaRow {
  id: number; name: string; checked: boolean;
  /** Another Alexa list holds this row: link to it if it is said here too, but never add it here. */
  elsewhere?: boolean;
}

export type Action =
  | { kind: 'casa_check'; shopping_id: number; checked: boolean }
  | { kind: 'casa_rename'; shopping_id: number; name: string }
  | { kind: 'casa_remove'; shopping_id: number }
  | { kind: 'casa_add'; name: string; uid: string }
  | { kind: 'alexa_add'; shopping_id: number; summary: string }
  | { kind: 'alexa_status'; uid: string; status: 'needs_action' | 'completed' }
  | { kind: 'alexa_rename'; uid: string; summary: string }
  | { kind: 'alexa_remove'; uid: string }
  /** Housekeeping: ticked items Casa already reflects; their rows go once removed. */
  | { kind: 'alexa_remove_done'; items: Array<{ uid: string; row_id: number }> }
  | { kind: 'link'; row_id: number; uid: string; summary: string }
  | { kind: 'link_new'; uid: string; shopping_id: number; summary: string; base: 'needs_action' | 'completed' }
  | { kind: 'history'; uid: string; summary: string }
  | { kind: 'row_update'; row_id: number; base?: 'needs_action' | 'completed'; summary?: string; missing_since?: string | null; done_at?: string | null; renamed_from?: null }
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
  /** Ticked items Casa reflects are removed from Alexa this long after both sides agreed. */
  grace?: number;
}

export const WINDOW = 100;
export const MARGIN = 5;
/** A Casa add not seen on Alexa after this is shown as unconfirmed; after a day it is retried. */
export const PENDING_WARN_MS = 10 * 60_000;
export const PENDING_DROP_MS = 24 * 3600_000;
/** A ticked item stays on Alexa this long (to un-tick a slip) unless the read is full. */
export const DONE_GRACE_MS = 2 * 3600_000;
/** At most this many removals per sync (each HA call is one batch; Amazon is slow). */
export const REMOVE_PER_SYNC = 30;
export const REMOVE_BATCH = 10;

const key = (s: string) => nameKey(stripAmount(s));

/**
 * What to do to bring Casa and Alexa together. Pure: the caller applies the
 * actions in order (links before adds).
 */
export interface Plan {
  actions: Action[];
  /** The read is complete (below the window), so absence means deleted. */
  trusted: boolean;
  unconfirmed: number; missing: number;
  /** Open / ticked items in this read. */
  open: number; done: number;
  /** Ticked items removed from Alexa by this plan; more already due than one sync removes. */
  clearing: number; more: number;
}

export function planAlexaSync(input: PlanInput): Plan {
  const { alexa, rows, casa, now } = input;
  const window = input.window ?? WINDOW;
  const grace = input.grace ?? DONE_GRACE_MS;
  const trusted = alexa.length < window - (input.margin ?? MARGIN);
  // Ticked Alexa items Casa reflects: candidates for housekeeping (oldest agreement first).
  const done: Array<{ uid: string; row_id: number; since: number }> = [];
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
      } else done.push({ uid: r.uid, row_id: r.id, since: Date.parse(r.done_at ?? r.created_at) });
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
    const upd: { base?: 'needs_action' | 'completed'; summary?: string; missing_since?: string | null; done_at?: string | null; renamed_from?: null } = {};
    if (r.missing_since) upd.missing_since = null;
    const echo = !!r.renamed_from && a.summary === r.renamed_from && key(a.summary) !== key(r.summary);
    const casaStatus = c.checked ? 'completed' : 'needs_action';
    if (a.status !== r.base) {
      if (casaStatus !== a.status) actions.push({ kind: 'casa_check', shopping_id: c.id, checked: a.status === 'completed' });
      upd.base = a.status;
    } else if (casaStatus !== r.base) {
      actions.push({ kind: 'alexa_status', uid: r.uid, status: casaStatus });
      upd.base = casaStatus;
    } else if (r.base === 'completed' && a.status === 'completed' && (echo || key(a.summary) === key(r.summary)) && key(c.name) === key(r.summary)) {
      // Ticked on both sides since an earlier sync, nothing else moving: housekeeping may remove it.
      done.push({ uid: r.uid, row_id: r.id, since: Date.parse(r.done_at ?? r.created_at) });
    }
    if (upd.base) upd.done_at = upd.base === 'completed' ? iso : null;
    if (r.renamed_from && key(a.summary) === key(r.summary)) upd.renamed_from = null;
    if (echo) {
      // Casa asked for a new name and Alexa still shows the old one: not a change made there.
      if (key(c.name) !== key(r.summary)) { actions.push({ kind: 'alexa_rename', uid: r.uid, summary: c.name }); upd.summary = c.name; }
    } else if (key(a.summary) !== key(r.summary)) {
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
      if (c.checked) actions.push({ kind: 'alexa_status', uid: hit.uid, status: 'completed' }, { kind: 'row_update', row_id: r.id, base: 'completed', done_at: iso });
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
    if (c.checked || c.elsewhere || linkedCasa.has(c.id)) continue;
    actions.push({ kind: 'alexa_add', shopping_id: c.id, summary: c.name });
  }

  // 5. Housekeeping: remove ticked items Casa reflects, after the grace period,
  //    or at once while the read is full (they hide the open items behind them).
  const due = done.filter((d) => !trusted || !(now - d.since < grace)).sort((x, y) => x.since - y.since);
  const go = due.slice(0, REMOVE_PER_SYNC);
  for (let i = 0; i < go.length; i += REMOVE_BATCH) {
    actions.push({ kind: 'alexa_remove_done', items: go.slice(i, i + REMOVE_BATCH).map(({ uid, row_id }) => ({ uid, row_id })) });
  }
  const open = alexa.filter((a) => a.status === 'needs_action').length;
  return { actions, trusted, unconfirmed, missing, open, done: alexa.length - open, clearing: go.length, more: due.length - go.length };
}

/* ------------------------------------------------------------- runner */

export interface MirrorDeps {
  entity: string;
  /** The store this list is for (names it in warnings); none for the plain Alexa list. */
  store?: string | null;
  /** Alexa's list now, or null when Home Assistant could not be asked; a throw carries the reason. */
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
  ok: boolean | null; at: string | null; error: string | null;
  /** Items in the last read: all, open, ticked. */
  alexa_items: number | null; open: number | null; done: number | null;
  trusted: boolean | null; unconfirmed: number; missing: number;
  /** Since when every read has been full (null: the last read was complete). */
  full_since: string | null;
  /** Syncs in a row that failed (HA unreadable or a call refused); reset by a clean one. */
  failures: number;
  /**
   * Plain reason the mirror is genuinely stuck, or null when it is fine
   * (including while it is still clearing ticked items). The list shows only this.
   */
  stuck: string | null;
  last: { pushed: number; pulled: number; checked: number; removed: number; cleared: number } | null;
  /** Every mirrored list on its own (`store` null: the plain Alexa list). The fields above sum them up. */
  lists?: Array<MirrorStatus & { store: string | null }>;
}

/** A failed sync is shown only once it has failed this many times in a row (one retry, about a minute). */
export const STUCK_AFTER_FAILURES = 2;
/** A full read is normal while ticked items are being cleared; past this it is shown. */
export const FULL_STUCK_MS = 30 * 60_000;

/**
 * The one plain warning the shopping list shows, or null. Stuck means: syncs
 * keep failing, the OPEN items alone fill Alexa's window, or the window has
 * stayed full for a long time despite housekeeping.
 */
export function stuckReason(s: Omit<MirrorStatus, 'stuck'>, now: number, window = WINDOW, margin = MARGIN, store: string | null = null): string | null {
  const list = store ? `${store} list` : 'list';
  if (s.ok === false && s.failures >= STUCK_AFTER_FAILURES) return `The Alexa ${list} is not in step: ${s.error}`;
  if (s.trusted === false && ((s.open ?? 0) >= window - margin || (s.full_since && now - Date.parse(s.full_since) >= FULL_STUCK_MS))) {
    return `Alexa's ${list} shows only its newest ${s.alexa_items} items (${s.open} open), so items further down cannot be seen and nothing missing there is treated as deleted.`;
  }
  if (s.unconfirmed) return `${s.unconfirmed} item${s.unconfirmed === 1 ? '' : 's'} sent to the Alexa ${list} ${s.unconfirmed === 1 ? 'is' : 'are'} not showing there yet.`;
  return null;
}

/** Runs one sync at a time: `poke` asks for one soon, `sync` runs one now. */
abstract class Syncer {
  private running: Promise<MirrorStatus> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;

  protected abstract run(): Promise<MirrorStatus>;

  /** Ask for a sync soon (debounced): after a Casa change or an HA state event. */
  poke(delayMs = 2000) {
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
}

export class AlexaMirror extends Syncer {
  private status: MirrorStatus = { ok: null, at: null, error: null, alexa_items: null, open: null, done: null, trusted: null, unconfirmed: 0, missing: 0, full_since: null, failures: 0, stuck: null, last: null };

  constructor(private readonly db: Database.Database, private readonly deps: MirrorDeps, private readonly list: MirrorList,
    private readonly clock: () => number = Date.now) {
    super();
    db.exec(`CREATE TABLE IF NOT EXISTS kitchen_alexa_mirror (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity TEXT NOT NULL, uid TEXT, summary TEXT NOT NULL, shopping_id INTEGER,
      base TEXT NOT NULL DEFAULT 'needs_action', origin TEXT NOT NULL,
      created_at TEXT NOT NULL, linked_at TEXT, last_seen_at TEXT, missing_since TEXT, done_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS kitchen_alexa_mirror_uid ON kitchen_alexa_mirror(entity, uid);`);
    const cols = (db.prepare('PRAGMA table_info(kitchen_alexa_mirror)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('done_at')) db.exec('ALTER TABLE kitchen_alexa_mirror ADD COLUMN done_at TEXT');
    if (!cols.includes('renamed_from')) db.exec('ALTER TABLE kitchen_alexa_mirror ADD COLUMN renamed_from TEXT');
    // The mirror used to be switched on and off; it is now always on while configured.
    const settings = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kitchen_settings'").get();
    if (settings) db.prepare("DELETE FROM kitchen_settings WHERE key = 'alexa_mirror'").run();
  }

  state(): MirrorStatus { return { ...this.status }; }

  private stuck(s: Omit<MirrorStatus, 'stuck'>) { return stuckReason(s, this.clock(), WINDOW, MARGIN, this.deps.store ?? null); }

  private rows(): MirrorRow[] {
    return this.db.prepare('SELECT id, uid, summary, shopping_id, base, origin, created_at, missing_since, done_at, renamed_from FROM kitchen_alexa_mirror WHERE entity = ?').all(this.deps.entity) as MirrorRow[];
  }

  private fail(at: string, error: string): MirrorStatus {
    const failures = this.status.failures + 1;
    const base = { ...this.status, ok: false, at, error, failures };
    this.status = { ...base, stuck: this.stuck(base) };
    return this.state();
  }

  protected async run(): Promise<MirrorStatus> {
    const at = new Date(this.clock()).toISOString();
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
    let alexa: AlexaItem[] | null; let casa: CasaRow[];
    try { alexa = await this.deps.list(); } catch (e) { return this.fail(at, `${why(e)}, so nothing was changed.`); }
    if (!alexa) return this.fail(at, `Home Assistant did not answer with Alexa's ${this.deps.store ? `${this.deps.store} ` : ''}list, so nothing was changed.`);
    try { casa = this.list.rows(); } catch (e) { return this.fail(at, `${why(e)}, so nothing was changed.`); }
    const plan = planAlexaSync({ alexa, rows: this.rows(), casa, now: this.clock() });
    const db = this.db; const entity = this.deps.entity;
    const counts = { pushed: 0, pulled: 0, checked: 0, removed: 0, cleared: 0 };
    const errors: string[] = [];
    const ha = async (service: string, data: Record<string, unknown>) => {
      const r = await this.deps.call('todo', service, { entity_id: entity, ...data }).catch((e) => ({ status: 0, body: String(e) }));
      if (r.status < 200 || r.status >= 300) {
        const why = typeof r.body === 'string' && r.body ? `: ${r.body.slice(0, 120)}` : '';
        errors.push(`${service} answered ${r.status || 'nothing'}${why}`);
        return false;
      }
      return true;
    };
    // A refused tick, rename or removal is not recorded as done: the link stays as it was
    // (its row_update / row_drop, always the next one, is skipped), so the next sync tries
    // again instead of reading Alexa's unchanged item as a change made there.
    let refused = false;
    for (const a of plan.actions) {
      if (refused && (a.kind === 'row_update' || a.kind === 'row_drop')) { refused = false; continue; }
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
        case 'alexa_status': if (!await ha('update_item', { item: a.uid, status: a.status })) refused = true; break;
        case 'alexa_rename':
          if (await ha('update_item', { item: a.uid, rename: a.summary })) {
            const from = alexa.find((i) => i.uid === a.uid)?.summary ?? null;
            db.prepare('UPDATE kitchen_alexa_mirror SET renamed_from = ? WHERE entity = ? AND uid = ?').run(from, entity, a.uid);
          } else refused = true;
          break;
        case 'alexa_remove': if (await ha('remove_item', { item: a.uid })) counts.removed++; else refused = true; break;
        case 'alexa_remove_done':
          // One call per batch (HA's remove_item takes a list). A refusal keeps the rows: the next
          // read shows what really went, and the rest is tried again.
          if (await ha('remove_item', { item: a.items.map((i) => i.uid) })) {
            const drop = db.prepare('DELETE FROM kitchen_alexa_mirror WHERE id = ?');
            db.transaction(() => { for (const i of a.items) drop.run(i.row_id); })();
            counts.cleared += a.items.length;
          }
          break;
        case 'link': db.prepare('UPDATE kitchen_alexa_mirror SET uid = ?, summary = ?, linked_at = ?, last_seen_at = ? WHERE id = ?').run(a.uid, a.summary, at, at, a.row_id); break;
        case 'link_new':
          db.prepare("INSERT OR IGNORE INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at, linked_at, last_seen_at, done_at) VALUES (?, ?, ?, ?, ?, 'casa', ?, ?, ?, ?)")
            .run(entity, a.uid, a.summary, a.shopping_id, a.base, at, at, at, a.base === 'completed' ? at : null);
          break;
        case 'history':
          db.prepare("INSERT OR IGNORE INTO kitchen_alexa_mirror (entity, uid, summary, shopping_id, base, origin, created_at, last_seen_at, done_at) VALUES (?, ?, ?, NULL, 'completed', 'history', ?, ?, ?)")
            .run(entity, a.uid, a.summary, at, at, at);
          break;
        case 'row_update': {
          const sets: string[] = ['last_seen_at = ?']; const vals: unknown[] = [at];
          if (a.base) { sets.push('base = ?'); vals.push(a.base); }
          if (a.summary !== undefined) { sets.push('summary = ?'); vals.push(a.summary); }
          if (a.missing_since !== undefined) { sets.push('missing_since = ?'); vals.push(a.missing_since); }
          if (a.renamed_from !== undefined) { sets.push('renamed_from = ?'); vals.push(a.renamed_from); }
          if (a.done_at !== undefined) { sets.push('done_at = ?'); vals.push(a.done_at); }
          db.prepare(`UPDATE kitchen_alexa_mirror SET ${sets.join(', ')} WHERE id = ?`).run(...vals, a.row_id);
          break;
        }
        case 'row_drop': db.prepare('DELETE FROM kitchen_alexa_mirror WHERE id = ?').run(a.row_id); break;
      }
    }
    const ok = errors.length === 0;
    const base = {
      ok, at, error: ok ? null : `Home Assistant refused ${errors.length} change(s): ${[...new Set(errors)].join('; ')}`,
      alexa_items: alexa.length, open: plan.open, done: plan.done, trusted: plan.trusted,
      unconfirmed: plan.unconfirmed, missing: plan.missing,
      full_since: plan.trusted ? null : (this.status.full_since ?? at),
      failures: ok ? 0 : this.status.failures + 1, last: counts,
    };
    this.status = { ...base, stuck: this.stuck(base) };
    // More ticked items are due than one sync removes, or the read was full: carry on shortly rather than in a minute.
    if (ok && counts.cleared && (plan.more || !plan.trusted)) this.poke(5000);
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

/** Which part of Casa's list one Alexa list mirrors. */
export interface ListScope {
  /** This Alexa list is for one store: only that store's rows, and new items go there. */
  store?: string;
  /** Stores with an Alexa list of their own: their rows are not added to this one. */
  others?: string[];
}

/**
 * The Casa side of the mirror over Kitchen + catalogue. Every change is a
 * history event with actor "alexa" and origin alexa, so a row shows that
 * Alexa added, checked or removed it. `added` gets rows still unmatched.
 */
export function kitchenMirrorList(kitchen: Kitchen, catalog: KitchenCatalog, added: (unmatched: number[]) => void, scope: ListScope = {}): MirrorList {
  /** Store ids that have their own list. One that cannot be told is not held back here (its own list says why). */
  const others = () => new Set((scope.others ?? []).map((n) => { try { return catalog.storeNamed(n)?.id; } catch { return undefined; } }));
  return {
    // An item on several stores' lists is one item on Alexa: the first open
    // entry stands for it; the next one appears when that one is ticked off.
    rows: () => {
      const seen = new Set<string>();
      const only = scope.store ? catalog.storeNamed(scope.store)?.id ?? null : undefined;
      const held = others();
      const all = (kitchen.shopping() as Array<ShoppingItem & { store_id: number | null }>)
        .filter((i) => only === undefined || (only !== null && i.store_id === only))
        .map((i) => ({ ...i, elsewhere: i.store_id !== null && held.has(i.store_id) }));
      // An entry this list has to carry stands before one another list carries.
      return all.sort((a, b) => Number(a.elsewhere) - Number(b.elsewhere) || a.id - b.id).filter((i) => {
        if (i.checked) return true;
        const k = nameKey(i.name);
        if (seen.has(k)) return false;
        seen.add(k); return true;
      }).map((i) => ({ id: i.id, name: i.name, checked: i.checked, ...(i.elsewhere ? { elsewhere: true } : {}) }));
    },
    check: (id, checked) => {
      if (kitchen.patchItem(id, { checked }, 'alexa')) catalog.event(id, 'alexa', 'alexa', 'checked', { checked });
      if (!checked) catalog.assign(id);
    },
    rename: (id, name) => {
      const before = kitchen.getItem(id);
      // "3 lb chicken" is an amount and a name, as when it is added.
      const i = parseIngredientLine(name);
      const amount = i.qty === null ? {} : { qty: i.qty_max ?? i.qty, unit: i.unit };
      if (!before || !kitchen.patchItem(id, { name: i.name || name, ...amount }, 'alexa')) return;
      catalog.event(id, 'alexa', 'alexa', 'edited', { field: 'name', from: before.name, to: name });
      if (!catalog.rematch(id, 'alexa')) added([id]);
    },
    remove: (id) => {
      const it = kitchen.getItem(id);
      if (kitchen.removeItem(id)) catalog.event(id, 'alexa', 'alexa', 'removed', { name: it?.name ?? null });
    },
    add: (text) => {
      const i = parseIngredientLine(text.slice(0, 200));
      const store = scope.store ? catalog.storeNamed(scope.store) ?? catalog.createStore({ name: scope.store }, 'alexa') : null;
      const id = kitchen.insertRow({ name: i.name || text.slice(0, 200), qty: i.qty_max ?? i.qty, unit: i.unit, note: i.note }, 'alexa', store && { store_id: store.id });
      let unmatched = catalog.afterAdd('alexa', 'alexa');
      // Already on that list: one row. (A matched item was merged by afterAdd.) The link then points
      // at a row that is gone, so the next sync takes the double off Alexa too.
      if (unmatched.includes(id) && catalog.foldSame(id, 'alexa')) unmatched = unmatched.filter((u) => u !== id);
      if (store) {
        if (kitchen.getItem(id)) catalog.event(id, 'casa', 'alexa', 'assigned', { to: store.id, reason: 'alexa list' });
      }
      if (unmatched.length) added(unmatched);
      return id;
    },
  };
}

/* ---------------------------------------------------- several lists */

/** One mirrored Alexa list; `store` null is the plain Alexa Shopping List. */
export interface AlexaListConfig { entity: string; store: string | null }

/**
 * The lists to mirror: `plain` is CASA_KITCHEN_ALEXA_TODO (one entity, no
 * store), `spec` is CASA_KITCHEN_ALEXA_LISTS ("Costco=todo.a, Walmart=todo.b").
 * A part that cannot be used is left out and named in `problems`, which the
 * shopping list shows.
 */
export function parseAlexaLists(plain: string, spec: string): { lists: AlexaListConfig[]; problems: string[] } {
  const lists: AlexaListConfig[] = plain.trim() ? [{ entity: plain.trim(), store: null }] : [];
  const problems: string[] = [];
  for (const part of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf('=');
    const store = part.slice(0, Math.max(at, 0)).trim(); const entity = part.slice(at + 1).trim();
    const bad = (why: string) => problems.push(`CASA_KITCHEN_ALEXA_LISTS: "${part}" ${why}, so that Alexa list is not kept in step.`);
    if (!store || !/^todo\.[a-z0-9_]+$/.test(entity)) bad('is not Store=todo.entity');
    else if (lists.some((l) => l.entity === entity)) bad('names a list that is already used');
    else if (lists.some((l) => l.store?.toLowerCase() === store.toLowerCase())) bad('names a store that already has a list');
    else lists.push({ entity, store });
  }
  return { lists, problems };
}

/** What the mirrors need of Home Assistant (src/ha.ts). */
export interface MirrorHa {
  states: ReadonlyMap<string, { state: string }>;
  request: Parameters<typeof readTodo>[0];
  callService: MirrorDeps['call'];
}

/**
 * All mirrored lists as one: a sync runs them one after another (the plain
 * list first, so what it places at a store reaches that store's list in the
 * same pass). One list failing never stops or changes another.
 */
export class AlexaMirrors extends Syncer {
  private readonly mirrors: Array<{ store: string | null; mirror: AlexaMirror }>;
  private readonly problems: string[];
  readonly entities: ReadonlySet<string>;

  constructor(d: { kitchen: Kitchen; catalog: KitchenCatalog; ha: MirrorHa; added: (unmatched: number[]) => void; lists: AlexaListConfig[]; problems?: string[]; clock?: () => number }) {
    super();
    this.problems = d.problems ?? [];
    this.entities = new Set(d.lists.map((l) => l.entity));
    const stores = d.lists.flatMap((l) => (l.store ? [l.store] : []));
    this.mirrors = d.lists.map(({ entity, store }) => ({
      store,
      mirror: new AlexaMirror(d.kitchen.db, {
        entity, store,
        list: async () => {
          const alexa = await readTodo((t, payload, ms) => d.ha.request(t, payload, ms), entity);
          // HA can answer with an old or empty list while the entity itself is down: never act on that.
          const state = d.ha.states.get(entity)?.state;
          if (alexa && (!state || state === 'unavailable')) throw new Error(`Home Assistant ${state ? 'says' : 'does not have'} Alexa's ${store ? `${store} ` : ''}list${state ? ' is unavailable' : ''}`);
          return alexa;
        },
        call: (domain, service, data) => d.ha.callService(domain, service, data),
      }, kitchenMirrorList(d.kitchen, d.catalog, d.added, store ? { store } : { others: stores }), d.clock),
    }));
  }

  state(): MirrorStatus {
    const lists = this.mirrors.map(({ store, mirror }) => ({ store, ...mirror.state() }));
    const sum = (f: (s: MirrorStatus) => number | null) => lists.reduce<number | null>((n, l) => { const v = f(l); return v === null ? n : (n ?? 0) + v; }, null);
    const text = (parts: Array<string | null>) => parts.filter(Boolean).join(' ') || null;
    const first = (f: (s: MirrorStatus) => string | null) => lists.map(f).filter((v): v is string => !!v).sort()[0] ?? null;
    const flag = (f: (s: MirrorStatus) => boolean | null) => (lists.some((l) => f(l) === false) ? false : lists.some((l) => f(l) === null) ? null : true);
    const last = lists.flatMap((l) => (l.last ? [l.last] : []));
    return {
      ok: this.problems.length ? false : flag((l) => l.ok), at: first((l) => l.at),
      error: text([...this.problems, ...lists.map((l) => l.error)]),
      alexa_items: sum((l) => l.alexa_items), open: sum((l) => l.open), done: sum((l) => l.done),
      trusted: flag((l) => l.trusted), unconfirmed: sum((l) => l.unconfirmed) ?? 0, missing: sum((l) => l.missing) ?? 0,
      full_since: first((l) => l.full_since), failures: Math.max(0, ...lists.map((l) => l.failures)),
      stuck: text([...this.problems, ...lists.map((l) => l.stuck)]),
      last: last.length ? last.reduce((a, b) => ({ pushed: a.pushed + b.pushed, pulled: a.pulled + b.pulled, checked: a.checked + b.checked, removed: a.removed + b.removed, cleared: a.cleared + b.cleared })) : null,
      lists,
    };
  }

  protected async run(): Promise<MirrorStatus> {
    for (const { mirror } of this.mirrors) await mirror.sync();
    return this.state();
  }
}
