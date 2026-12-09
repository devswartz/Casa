import Database from 'better-sqlite3';
import { join } from 'node:path';

/**
 * PERSON-TO-PERSON NOTES FROM THE MAP (Devon, 2026-12-04).
 *
 * Affectionate, not practical: the main action is a one-tap "Thinking of you"
 * (a little burst of hearts, usually with a sweet line), plus a chosen emoji,
 * a short free text, and a low-key "check in?" request. People text each other
 * for logistics; this is the Life360-style nudge that says "you crossed my
 * mind".
 *
 * WHO MAY SEND TO WHOM. Both ends must be PEOPLE on the map (a tracker, the
 * dog's collar, has nobody to read it), both must be Casa users whose role
 * opens the `people` surface, and each must be visible to the other's role in
 * people.yaml. Nothing new is revealed: a key the sender cannot see is a 404,
 * exactly as everywhere else on the Map.
 *
 * DELIVERY. One APNs payload to every device the recipient registered, through
 * the same Push.sendToUser() the place alerts use. A recipient with no device
 * is an error the sender reads ("Vida hasn't enabled notifications in
 * CasaHub"), never a quiet success. Every attempt is logged with its result;
 * the text is kept in this store (the two people's own thread), never in the
 * audit log or any admin view.
 *
 * PRIVACY. A check-in answer carries the replier's place, age and battery,
 * UNLESS they have paused sharing: then it says "sharing is paused" and no
 * location at all.
 */

export const MAX_TEXT = 140;
/** Per sender -> recipient, rolling hour. */
export const RATE_PER_HOUR = 10;
/** The same body to the same person inside this window is a double tap. */
export const DEDUPE_MS = 30_000;

/** The burst: hearts and soft things. Also the picker's palette. */
export const LOVE_EMOJI = ['💕', '🥰', '😘', '🫶', '✨', '🌹', '🤗', '😍', '💌', '🧸', '🌙', '❤️', '💖', '💗', '🌸', '☀️'];

/** The sweet lines. Varied on purpose; repeats of the last few are avoided. */
export const SWEET_LINES = [
  'Just thinking about you',
  'Hope your day is going great',
  "You're my favourite person",
  'Sending you a hug',
  'Miss you!',
  "Thought you'd want a smile",
  'You make everything better',
  'Can’t wait to see you',
  'Hope you’re having a lovely time',
  'Sending good vibes your way',
  'You’ve got this',
  'Just because',
];

export type MessageKind = 'love' | 'emoji' | 'text' | 'checkin' | 'heart' | 'okay';
/** What a sender may start; `heart` and `okay` are replies. */
const SEND_KINDS = new Set<MessageKind>(['love', 'emoji', 'text', 'checkin']);

export interface MsgPerson {
  key: string;
  name: string;
  ha_person?: string | null;
  visible_to: string[];
}

export interface MsgLive {
  key: string;
  place_name: string | null;
  geocode: string | null;
  /** Outside a saved place: its area, worked out on this server (src/area-names.ts). Null while paused. */
  area?: { at: string | null } | null;
  last_ms: number | null;
  battery: number | null;
  /** When `battery` was read; a reading over 3 h old is not sent as current. */
  battery_at?: number | null;
  kind: 'person' | 'tracker';
}

export interface PushResult { sent: number; failed: number; pruned: number; errors: string[] }

export interface MessagesDeps {
  dataDir: string;
  people: {
    list(): MsgPerson[];
    one(key: string): MsgLive | null;
    isPaused(key: string): boolean;
  };
  /** The Casa user for a name, or null: users.yaml. */
  roleOf(user: string): string | null;
  /** Does this role open the `people` surface (policy.yaml)? */
  surfaceAllowed(role: string): boolean;
  push: {
    sendToUser(user: string, payload: unknown): Promise<PushResult>;
    devicesFor(user: string): string[];
  };
  now?: () => number;
  rng?: () => number;
  log?: (m: string) => void;
}

export interface MessageRow {
  id: number;
  ts: number;
  sender: string;
  recipient: string;
  kind: MessageKind;
  body: string;
  reply_to: number | null;
  answered_ms: number | null;
  result: string;
  sent: number;
  failed: number;
  error: string | null;
}

/** Why a send was refused: an HTTP status and words for the sender. */
export interface Refusal { status: number; error: string; reason: string }

export type SendOutcome =
  | { ok: true; message: MessageRow; sent: number; failed: number; warning?: string }
  | ({ ok: false; message?: MessageRow } & Refusal);

export interface SendInput { kind?: unknown; text?: unknown; emoji?: unknown }

const firstWord = (s: string) => String(s || '').trim().split(/\s+/)[0] || s;

/** "2 min ago" for a push body. Server-side, so it is right when sent. */
export function agoWords(ms: number | null, now: number): string {
  if (ms == null) return 'time unknown';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** The body of a check-in answer. A paused person's carries NO location. */
export function okayBody(name: string, live: MsgLive | null, paused: boolean, now: number): string {
  const who = firstWord(name);
  if (paused) return `${who} is okay · sharing is paused`;
  if (!live || live.last_ms == null) return `${who} is okay · no recent location`;
  const where = live.place_name ? `at ${live.place_name}` : live.area?.at ? live.area.at : live.geocode ? `near ${live.geocode}` : 'out and about';
  const bat = live.battery != null && !(live.battery_at != null && Date.now() - live.battery_at > 3 * 3_600_000) ? ` · 🔋 ${Math.round(live.battery)}%` : '';
  return `${who} is okay · ${where}, ${agoWords(live.last_ms, now)}${bat}`;
}

/** The APNs payload. thread-id per SENDER so one person's notes stack. */
export function messagePayload(m: { id: number; sender: string; kind: MessageKind }, senderName: string, body: string): Record<string, unknown> {
  return {
    aps: {
      alert: { title: firstWord(senderName), body },
      sound: 'default',
      'thread-id': `msg-${m.sender}`,
      /* Actionable categories need a CasaHub build that registers them
         (CASA_LOVE: "Send a heart back"; CASA_CHECKIN: "I'm okay"). An app
         that does not know a category shows the plain notification, so this
         is safe to send today. */
      category: m.kind === 'checkin' ? 'CASA_CHECKIN' : 'CASA_LOVE',
    },
    casa_url: `casa://map/${encodeURIComponent(m.sender)}/msg/${m.id}`,
    casa_msg: { id: m.id, from: m.sender, kind: m.kind },
  };
}

export class Messages {
  private db: Database.Database;
  private now: () => number;
  private rng: () => number;

  constructor(private deps: MessagesDeps) {
    this.now = deps.now ?? Date.now;
    this.rng = deps.rng ?? Math.random;
    this.db = new Database(join(deps.dataDir, 'messages.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          INTEGER NOT NULL,
        sender      TEXT NOT NULL,
        recipient   TEXT NOT NULL,
        kind        TEXT NOT NULL,
        body        TEXT NOT NULL,
        reply_to    INTEGER,
        answered_ms INTEGER,
        result      TEXT NOT NULL,
        sent        INTEGER NOT NULL DEFAULT 0,
        failed      INTEGER NOT NULL DEFAULT 0,
        error       TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_pair ON messages (sender, recipient, ts);
      CREATE TABLE IF NOT EXISTS message_mutes (
        user TEXT NOT NULL,
        from_person TEXT NOT NULL,
        PRIMARY KEY (user, from_person)
      );
    `);
  }

  close(): void { this.db.close(); }

  private person(key: string): MsgPerson | undefined {
    return this.deps.people.list().find((c) => c.key === key);
  }

  /** A person on the map whom a Casa user stands behind, and who can open the Map. */
  private reachable(key: string): { person: MsgPerson; role: string } | null {
    const person = this.person(key);
    if (!person || !person.ha_person) return null;
    const role = this.deps.roleOf(key);
    if (!role || !this.deps.surfaceAllowed(role)) return null;
    return { person, role };
  }

  /**
   * May `sender` (with `senderRole`) send to `key`? 404 for a key the sender
   * cannot see; 400 with words for one they can see but cannot message.
   */
  check(sender: string, senderRole: string, key: string): Refusal | null {
    const target = this.person(key);
    if (!this.deps.surfaceAllowed(senderRole) || !target || !target.visible_to.includes(senderRole)) {
      return { status: 404, error: 'not_found', reason: 'not found' };
    }
    const name = firstWord(target.name);
    if (key === sender) return { status: 400, error: 'self', reason: 'You can’t send a note to yourself.' };
    if (!target.ha_person) return { status: 400, error: 'not_a_person', reason: `${name} can’t read messages.` };
    const to = this.reachable(key);
    if (!to) return { status: 400, error: 'not_a_user', reason: `${name} isn’t a Casa user.` };
    const me = this.person(sender);
    if (!me || !me.ha_person) return { status: 400, error: 'not_on_map', reason: 'You need to be on the Map to send notes.' };
    if (!me.visible_to.includes(to.role)) return { status: 400, error: 'not_mutual', reason: `${name} can’t see you on the Map.` };
    return null;
  }

  /** The Message button's state for every person the caller can see. */
  peers(sender: string, senderRole: string): Array<{ key: string; can: boolean; why: string | null; devices: boolean; muted: boolean }> {
    if (!this.deps.surfaceAllowed(senderRole)) return [];
    const muted = new Set(this.mutedBy(sender));
    return this.deps.people.list()
      .filter((c) => c.visible_to.includes(senderRole) && c.key !== sender)
      .map((c) => {
        const r = this.check(sender, senderRole, c.key);
        return { key: c.key, can: !r, why: r ? r.reason : null, devices: !r && this.deps.push.devicesFor(c.key).length > 0, muted: muted.has(c.key) };
      });
  }

  mutedBy(user: string): string[] {
    return this.db.prepare('SELECT from_person FROM message_mutes WHERE user = ?').all(user).map((r) => (r as { from_person: string }).from_person);
  }

  setMute(user: string, from: string, on: boolean): void {
    if (on) this.db.prepare('INSERT OR IGNORE INTO message_mutes (user, from_person) VALUES (?, ?)').run(user, from);
    else this.db.prepare('DELETE FROM message_mutes WHERE user = ? AND from_person = ?').run(user, from);
  }

  private recentBodies(sender: string, recipient: string, n: number): string[] {
    return this.db.prepare('SELECT body FROM messages WHERE sender = ? AND recipient = ? ORDER BY id DESC LIMIT ?')
      .all(sender, recipient, n).map((r) => (r as { body: string }).body);
  }

  private pick<T>(xs: readonly T[], avoid: (x: T) => boolean): T {
    const fresh = xs.filter((x) => !avoid(x));
    const pool = fresh.length ? fresh : xs;
    return pool[Math.min(pool.length - 1, Math.floor(this.rng() * pool.length))]!;
  }

  /**
   * One "Thinking of you": two or three hearts, usually with a sweet line.
   * The line avoids the last few this sender sent this recipient, so a run of
   * taps reads as a person, not a loop.
   */
  loveBody(sender: string, recipient: string, avoidBodies: string[] = []): string {
    const recent = [...avoidBodies, ...this.recentBodies(sender, recipient, 4)];
    const n = 2 + Math.floor(this.rng() * 2);
    const used = new Set<string>();
    const hearts: string[] = [];
    for (let i = 0; i < n; i++) {
      const e = this.pick(LOVE_EMOJI, (x) => used.has(x));
      used.add(e);
      hearts.push(e);
    }
    const burst = hearts.join('');
    // Two in three carry a line; a bare burst is lovely too.
    if (this.rng() < 1 / 3) {
      const bare = recent.some((b) => b === burst);
      if (!bare) return burst;
    }
    const line = this.pick(SWEET_LINES, (l) => recent.some((b) => b.includes(l)));
    return `${line} ${burst}`;
  }

  /**
   * The note the button will send next, shown BEFORE it is sent (Devon,
   * 2026-12-09). `not` is what the screen shows now, so a shuffle always
   * changes it. The send route takes this exact text back and re-checks it
   * with isLoveText(), so only what propose() could have made goes out.
   */
  propose(sender: string, recipient: string, not?: string): string {
    const avoid = typeof not === 'string' && not ? [not] : [];
    for (let i = 0; i < 6; i++) {
      const b = this.loveBody(sender, recipient, avoid);
      if (b !== not) return b;
    }
    return this.loveBody(sender, recipient, avoid);
  }

  /** Is `t` exactly something loveBody() can make: [a sweet line + space] then 2-3 distinct hearts? */
  static isLoveText(t: string): boolean {
    const burst = (rest: string, used: Set<string>): boolean => {
      if (!rest) return used.size >= 2 && used.size <= 3;
      if (used.size >= 3) return false;
      return LOVE_EMOJI.some((e) => !used.has(e) && rest.startsWith(e) && burst(rest.slice(e.length), new Set([...used, e])));
    };
    if (burst(t, new Set())) return true;
    return SWEET_LINES.some((l) => t.startsWith(`${l} `) && burst(t.slice(l.length + 1), new Set()));
  }

  /** Validate a send request into a kind and body, or say what is wrong. */
  compose(sender: string, recipient: string, b: SendInput): { kind: MessageKind; body: string } | Refusal {
    const kind = (b.kind === undefined ? (b.text !== undefined ? 'text' : b.emoji !== undefined ? 'emoji' : 'love') : b.kind) as MessageKind;
    if (typeof kind !== 'string' || !SEND_KINDS.has(kind)) return { status: 400, error: 'bad_kind', reason: 'kind must be love, emoji, text or checkin' };
    if (kind === 'love') {
      // The text the sender saw in the preview; an older client sends none and the server picks.
      if (b.text !== undefined) {
        if (typeof b.text !== 'string' || !Messages.isLoveText(b.text)) return { status: 400, error: 'bad_love', reason: 'That message isn’t one of the offered ones. Shuffle for another.' };
        return { kind, body: b.text };
      }
      return { kind, body: this.loveBody(sender, recipient) };
    }
    if (kind === 'emoji') {
      if (typeof b.emoji !== 'string' || !LOVE_EMOJI.includes(b.emoji)) return { status: 400, error: 'bad_emoji', reason: 'pick one of the hearts offered' };
      return { kind, body: b.emoji };
    }
    if (kind === 'text') {
      const t = typeof b.text === 'string' ? b.text.replace(/\s+/g, ' ').trim() : '';
      if (!t) return { status: 400, error: 'empty', reason: 'Write something first.' };
      if ([...t].length > MAX_TEXT) return { status: 400, error: 'too_long', reason: `Keep it to ${MAX_TEXT} characters.` };
      return { kind, body: t };
    }
    const from = firstWord(this.person(sender)?.name ?? sender);
    return { kind, body: `${from} would love a quick check-in. Tap to say you’re okay.` };
  }

  /** Rate and double-tap limits for sender -> recipient. */
  private limited(sender: string, recipient: string, body: string, now: number): Refusal | null {
    const name = firstWord(this.person(recipient)?.name ?? recipient);
    const dup = this.db.prepare(`SELECT 1 FROM messages WHERE sender = ? AND recipient = ? AND body = ? AND ts > ? AND result IN ('sent', 'partial') LIMIT 1`)
      .get(sender, recipient, body, now - DEDUPE_MS);
    if (dup) return { status: 429, error: 'duplicate', reason: 'Already sent — that one is on its way.' };
    const n = (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND recipient = ? AND ts > ? AND result IN ('sent', 'partial')`)
      .get(sender, recipient, now - 3_600_000) as { n: number }).n;
    if (n >= RATE_PER_HOUR) return { status: 429, error: 'rate_limited', reason: `That’s a lot of love for one hour — ${name} has ${RATE_PER_HOUR} from you already. Try again a little later.` };
    return null;
  }

  private record(r: Omit<MessageRow, 'id' | 'answered_ms'>): MessageRow {
    const info = this.db.prepare(`INSERT INTO messages (ts, sender, recipient, kind, body, reply_to, result, sent, failed, error)
      VALUES (@ts, @sender, @recipient, @kind, @body, @reply_to, @result, @sent, @failed, @error)`).run(r);
    return this.get(Number(info.lastInsertRowid))!;
  }

  private finish(id: number, result: string, sent: number, failed: number, error: string | null): MessageRow {
    this.db.prepare('UPDATE messages SET result = ?, sent = ?, failed = ?, error = ? WHERE id = ?').run(result, sent, failed, error, id);
    return this.get(id)!;
  }

  get(id: number): MessageRow | null {
    return (this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined) ?? null;
  }

  /** The common path for a first note and a reply. */
  private async deliver(sender: string, recipient: string, kind: MessageKind, body: string, replyTo: number | null): Promise<SendOutcome> {
    const now = this.now();
    const lim = this.limited(sender, recipient, body, now);
    if (lim) return { ok: false, ...lim };
    const name = firstWord(this.person(recipient)?.name ?? recipient);
    const base = { ts: now, sender, recipient, kind, body, reply_to: replyTo, sent: 0, failed: 0 };
    if (this.mutedBy(recipient).includes(sender)) {
      const message = this.record({ ...base, result: 'muted', error: 'recipient muted the sender' });
      return { ok: false, message, status: 409, error: 'muted', reason: `${name} has muted notes from you.` };
    }
    if (this.deps.push.devicesFor(recipient).length === 0) {
      const message = this.record({ ...base, result: 'no_device', error: 'no registered device' });
      return { ok: false, message, status: 409, error: 'no_device', reason: `${name} hasn’t enabled notifications in CasaHub.` };
    }
    const message = this.record({ ...base, result: 'sending', error: null });
    const senderName = this.person(sender)?.name ?? sender;
    let r: PushResult;
    try {
      r = await this.deps.push.sendToUser(recipient, messagePayload(message, senderName, body));
    } catch (err) {
      r = { sent: 0, failed: 1, pruned: 0, errors: [(err as Error).message] };
    }
    const err = r.errors.length ? r.errors.join('; ').slice(0, 300) : null;
    if (r.sent === 0) {
      const done = this.finish(message.id, 'failed', 0, r.failed, err);
      this.deps.log?.(`messages: ${sender} -> ${recipient} #${message.id} FAILED: ${err}`);
      return { ok: false, message: done, status: 502, error: 'push_failed', reason: `Couldn’t reach ${name}’s phone${err ? `: ${err}` : ''}.` };
    }
    const done = this.finish(message.id, r.failed ? 'partial' : 'sent', r.sent, r.failed, err);
    return { ok: true, message: done, sent: r.sent, failed: r.failed, ...(r.failed ? { warning: `Reached ${r.sent} of ${r.sent + r.failed} of ${name}’s devices.` } : {}) };
  }

  /** A first note from `sender` to `key`. */
  async send(sender: string, senderRole: string, key: string, b: SendInput): Promise<SendOutcome> {
    const bad = this.check(sender, senderRole, key);
    if (bad) return { ok: false, ...bad };
    const c = this.compose(sender, key, b ?? {});
    if ('status' in c) return { ok: false, ...c };
    return this.deliver(sender, key, c.kind, c.body, null);
  }

  /**
   * The recipient answers note `id`: a heart back (any note) or "I'm okay"
   * (a check-in). Only the note's recipient may answer it; anybody else gets
   * the 404 a note that does not exist gets.
   */
  async reply(user: string, role: string, id: number, b: { kind?: unknown }): Promise<SendOutcome> {
    const m = this.get(id);
    if (!m || m.recipient !== user) return { ok: false, status: 404, error: 'not_found', reason: 'not found' };
    const bad = this.check(user, role, m.sender);
    if (bad) return { ok: false, ...bad };
    const kind = b?.kind ?? (m.kind === 'checkin' ? 'okay' : 'heart');
    let body: string;
    if (kind === 'heart') {
      body = this.pick(['❤️', '💕', '🥰', '😘', '🫶', '💖'], (x) => this.recentBodies(user, m.sender, 2).includes(x));
    } else if (kind === 'okay') {
      if (m.kind !== 'checkin') return { ok: false, status: 400, error: 'not_checkin', reason: 'Only a check-in asks for that.' };
      const now = this.now();
      body = okayBody(this.person(user)?.name ?? user, this.deps.people.one(user), this.deps.people.isPaused(user), now);
    } else {
      return { ok: false, status: 400, error: 'bad_kind', reason: 'kind must be heart or okay' };
    }
    const out = await this.deliver(user, m.sender, kind as MessageKind, body, m.id);
    if (out.ok) this.db.prepare('UPDATE messages SET answered_ms = ? WHERE id = ? AND answered_ms IS NULL').run(this.now(), m.id);
    return out;
  }

  /** The two people's own recent notes, newest first. Only theirs. */
  thread(user: string, other: string, limit = 20): MessageRow[] {
    return this.db.prepare(`SELECT * FROM messages WHERE ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))
      ORDER BY id DESC LIMIT ?`).all(user, other, other, user, limit) as MessageRow[];
  }

  /** The delivery log for an admin view: who, when, what happened. NO bodies. */
  log(limit = 100): Array<Omit<MessageRow, 'body'>> {
    return this.db.prepare(`SELECT id, ts, sender, recipient, kind, reply_to, answered_ms, result, sent, failed, error
      FROM messages ORDER BY id DESC LIMIT ?`).all(Math.max(1, Math.min(500, limit))) as Array<Omit<MessageRow, 'body'>>;
  }
}
