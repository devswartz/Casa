/*
 * casa-vault's record of the vault items IT created (docs/vault.md, "Writing").
 *
 * `casa-vault set` may change an item only when its id is in this record.
 * The record lives in casa's data dir on CT117 (data/vault-created.json),
 * which no agent can write, so a vault item cannot be made "ours" by giving it
 * a marker field by hand: the marker on the item is for humans to see, this
 * file is the authority. Ids, names, who and when only; never a value.
 *
 * Read from disk at every check (tiny file, rare writes), written atomically.
 * An unreadable or malformed record refuses every update with the reason; it
 * is never treated as empty-and-fine for a write it cannot vouch for.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { VaultError } from './vault.js';

export interface OwnedEntry { name: string; created_at: string; by: string; updated_at?: string }

export class VaultOwned {
  constructor(private file: string, private now: () => number = Date.now) {}

  /** The record, or a VaultError naming the problem. A file that does not exist yet is an empty record. */
  read(): Record<string, OwnedEntry> {
    let raw: string;
    try { raw = readFileSync(this.file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
      throw new VaultError(500, 'record_unreadable', `casa cannot read its record of the items casa-vault created (${this.file}): ${(e as Error).message}`);
    }
    try {
      const j = JSON.parse(raw) as { items?: Record<string, OwnedEntry> };
      if (!j || typeof j !== 'object' || typeof j.items !== 'object' || !j.items) throw new Error('no items');
      return j.items;
    } catch {
      throw new VaultError(500, 'record_unreadable', `casa's record of the items casa-vault created (${this.file}) is malformed; no item can be changed until it is fixed`);
    }
  }

  has(id: string): boolean { return Object.prototype.hasOwnProperty.call(this.read(), id); }

  private save(items: Record<string, OwnedEntry>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ items }, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  add(id: string, name: string, by: string): void {
    const items = this.read();
    items[id] = { name, by, created_at: new Date(this.now()).toISOString() };
    this.save(items);
  }

  touch(id: string, name: string): void {
    const items = this.read();
    const e = items[id];
    if (!e) return;
    items[id] = { ...e, name, updated_at: new Date(this.now()).toISOString() };
    this.save(items);
  }
}
