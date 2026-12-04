/**
 * A person's accent colour on the Map: the coloured dot beside the name, the
 * selection glow, and the colour of the initials disc a person with no photo
 * gets. How a person LOOKS is their photo (src/avatars.ts); this is only the
 * colour. It is stored as `ring` — the name it had when markers sat inside a
 * coloured ring — and the API field keeps that name.
 *
 * Map icons (a catalog of emoji) are gone. Their table, `person_icons`, is
 * kept as it is so a rollback finds its rows: the `icon` column is neither
 * read nor written any more, and a row that still holds one is simply an
 * accent. The route and the chooser's old `icon` field are ignored.
 *
 * The accent catalog is here and only here: every /api/v1/people row is served
 * with its resolved `ring` (key + hue) and the chooser reads GET
 * /api/v1/people/accents. A key the catalog does not know resolves to null:
 * the automatic hue by list position.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';

/**
 * Ring colours. `hue` is the same `H S%` string the map's positional palette
 * uses, so `--h` takes either. No row (null) means "the automatic hue by list
 * position", exactly the colour everybody had before icons existed.
 */
export const RINGS: ReadonlyArray<{ key: string; word: string; hue: string }> = [
  { key: 'sky', word: 'Sky', hue: '200 85%' },
  { key: 'pink', word: 'Pink', hue: '322 60%' },
  { key: 'mint', word: 'Mint', hue: '150 52%' },
  { key: 'violet', word: 'Violet', hue: '268 70%' },
  { key: 'teal', word: 'Teal', hue: '186 70%' },
  { key: 'amber', word: 'Amber', hue: '42 92%' },
  { key: 'coral', word: 'Coral', hue: '8 82%' },
  { key: 'lime', word: 'Lime', hue: '88 60%' },
  { key: 'blue', word: 'Blue', hue: '225 80%' },
  { key: 'rose', word: 'Rose', hue: '350 75%' },
];
const RING_BY_KEY = new Map(RINGS.map((r) => [r.key, r]));

export const ringDef = (key: unknown): { key: string; word: string; hue: string } | null =>
  (typeof key === 'string' ? RING_BY_KEY.get(key) ?? null : null);

/** What a /api/v1/people row carries. Null is "not chosen". */
export interface ResolvedAccent { ring: { key: string; hue: string } | null }

export const resolve = (key: string | null | undefined): ResolvedAccent => {
  const r = ringDef(key ?? null);
  return { ring: r ? { key: r.key, hue: r.hue } : null };
};

/** Everything the chooser needs. */
export const accents = () => ({ rings: RINGS });

/**
 * Who may change a person's look (accent, photo) or pause their sharing: that
 * person, for themselves, or an admin, for anybody they can see — INCLUDING a
 * tracker with no login of its own (the dog's collar): this is household
 * decoration, not a privacy decision. Visibility is the caller's job
 * (maySeePerson) and is checked first, so a hidden person is a 404 before
 * this is ever asked.
 */
export const mayEditLook = (principal: { user: string; role: string }, personKey: string): boolean =>
  principal.role === 'admin' || principal.user === personKey;

export class PersonAccents {
  private db: Database.Database;
  private cache: Map<string, string | null> | null = null;

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS person_icons (
        person     TEXT PRIMARY KEY,
        icon       TEXT,
        ring       TEXT,
        updated_ms INTEGER NOT NULL,
        updated_by TEXT
      );
    `);
  }

  private rows(): Map<string, string | null> {
    if (!this.cache) {
      this.cache = new Map((this.db.prepare('SELECT person,ring FROM person_icons').all() as Array<{ person: string; ring: string | null }>)
        .map((r) => [r.person, r.ring]));
    }
    return this.cache;
  }

  of(person: string): ResolvedAccent {
    return resolve(this.rows().get(person));
  }

  /**
   * Set (or clear, with null) one person's accent. Throws on a key the
   * catalog does not know: the route answers 400 before reaching here. Only
   * `ring` is written; a legacy `icon` value in the row is left as it was.
   */
  set(person: string, ring: string | null, by: string): ResolvedAccent {
    if (ring !== null && !ringDef(ring)) throw new Error(`unknown accent: ${ring}`);
    this.db.prepare(`INSERT INTO person_icons (person,ring,updated_ms,updated_by) VALUES (?,?,?,?)
      ON CONFLICT(person) DO UPDATE SET ring=excluded.ring, updated_ms=excluded.updated_ms, updated_by=excluded.updated_by`)
      .run(person, ring, this.now(), by);
    this.cache = null;
    return this.of(person);
  }

  close(): void { this.db.close(); }
}
