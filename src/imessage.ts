/*
 * iMessage in casa, through BlueBubbles on Devon's Mac (docs/imessage.md).
 *
 * casa-api holds ONE link to the Mac: REST calls through BBClient and the live
 * socket.io feed through BBSocket (src/imessage-bb.ts). Browsers talk only to
 * casa (src/imessage-routes.ts). This class owns:
 *
 *   status     what the page's banner says: not configured / Mac unreachable /
 *              password refused / Private API off / helper not connected /
 *              live updates reconnecting / ok. Never an empty list as success.
 *   normalise  BlueBubbles' chat and message objects into the small shapes the
 *              page draws (no BlueBubbles field names leak past this file).
 *   realtime   socket events fanned out to the open pages; after every
 *              (re)connect a catch-up asks message/query for everything since
 *              the last message seen, so a dropped link loses nothing.
 *   push       (OFF by default, Devon 2026-12-10) new incoming messages to the phone (pushDecision): not for
 *              his own, not muted chats, not while the Messages page is open
 *              and visible, sender + text unless "hide text" is on.
 *   prefs      pins, mutes, read marks, hide-text, last seen: a small JSON
 *              file in the data dir (casa's usual pattern). Message bodies are
 *              never stored or logged; only BlueBubbles holds them.
 */
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BBClient, BBError, BBSocket, type BBConfig } from './imessage-bb.js';

/* ------------------------------------------------------------------ shapes */

export type StatusState = 'not_configured' | 'connecting' | 'unreachable' | 'auth_failed' | 'private_api_off' | 'helper_down' | 'ok';

export interface IMStatus {
  state: StatusState;
  /** One plain sentence for the banner; empty when ok. */
  reason: string;
  /** The live socket is up (new messages arrive by themselves). */
  live: boolean;
  private_api: boolean;
  helper: boolean;
  server_version: string | null;
  os_version: string | null;
  checked_at: number;
  reconnect_at: number | null;
}

export interface Person { address: string; name: string | null }
export interface Attachment { guid: string; mime: string; name: string; size: number; w: number | null; h: number | null; sticker: boolean }
export interface Message {
  guid: string;
  chat: string | null;
  kind: 'message' | 'reaction' | 'event';
  text: string;
  subject: string | null;
  from_me: boolean;
  sender: Person | null;
  at: number;
  delivered_at: number | null;
  read_at: number | null;
  edited_at: number | null;
  unsent: boolean;
  error: number;
  service: 'iMessage' | 'SMS' | null;
  attachments: Attachment[];
  reply_to: string | null;
  effect: string | null;
  link: string | null;
  /** For kind 'reaction': which message, which tapback, added or removed. */
  reaction: { target: string; part: number; type: string; emoji: string | null; remove: boolean } | null;
}
export interface Chat {
  guid: string;
  name: string;
  custom_name: boolean;
  is_group: boolean;
  participants: Person[];
  service: 'iMessage' | 'SMS';
  last: Message | null;
  unread: boolean;
  pinned: boolean;
  muted: boolean;
}

/* --------------------------------------------------------------- normalise */

const REACTIONS = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji'];

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** At most `max` visible characters, "…" when cut. Never splits a surrogate pair, a ZWJ sequence, a flag,
 *  a skin tone or a variation selector (a plain .slice() on UTF-16 units does). */
export function clipText(s: string, max: number, ell = '…'): string {
  if (s.length <= max) return s;
  const g = [...GRAPHEMES.segment(s)];
  return g.length <= max ? s : `${g.slice(0, Math.max(0, ell ? max - 1 : max)).map((x) => x.segment).join('')}${ell}`;
}

/** BlueBubbles gives tapbacks as numbers (2000-2006 add, 3000-3006 remove) or as strings ("love", "-love"). */
export function reactionOf(t: unknown, emoji?: unknown): { type: string; remove: boolean } | null {
  if (typeof t === 'number') {
    if (t >= 2000 && t <= 2006) return { type: REACTIONS[t - 2000]!, remove: false };
    if (t >= 3000 && t <= 3006) return { type: REACTIONS[t - 3000]!, remove: true };
    return null;
  }
  if (typeof t === 'string' && t) {
    const remove = t.startsWith('-');
    const type = t.replace(/^-/, '');
    if (REACTIONS.includes(type)) return { type, remove };
    if (/^\d+$/.test(t)) return reactionOf(Number(t), emoji);
  }
  return null;
}

/** "p:0/GUID" or "bp:GUID" → { guid, part }. */
export function targetOf(a: unknown): { guid: string; part: number } {
  const s = String(a ?? '');
  const m = /^p:(\d+)\/(.+)$/.exec(s);
  if (m) return { guid: m[2]!, part: Number(m[1]) };
  return { guid: s.replace(/^bp:/, ''), part: 0 };
}

export function normAddress(a: string): string {
  const s = String(a || '').trim().toLowerCase();
  if (s.includes('@')) return s;
  const d = s.replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/i;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const serviceOf = (v: unknown): 'iMessage' | 'SMS' | null => {
  const s = String(v ?? '');
  return /^sms|^rcs/i.test(s) ? 'SMS' : /imessage/i.test(s) ? 'iMessage' : null;
};

type Raw = Record<string, any>;

export function normMessage(m: Raw, nameOf: (addr: string) => string | null, chatGuid?: string): Message {
  const handle = (m.handle ?? null) as Raw | null;
  const addr = str(handle?.address);
  const react = reactionOf(m.associatedMessageType, m.associatedMessageEmoji);
  const itemType = Number(m.itemType ?? 0);
  const kind: Message['kind'] = react && m.associatedMessageGuid ? 'reaction' : itemType > 0 ? 'event' : 'message';
  const atts: Attachment[] = (Array.isArray(m.attachments) ? m.attachments : [])
    .filter((a: Raw) => a && a.guid && !a.hideAttachment && !/\.pluginPayloadAttachment$/i.test(str(a.transferName)))
    .map((a: Raw) => ({ guid: str(a.guid), mime: str(a.mimeType) || 'application/octet-stream', name: str(a.transferName) || 'attachment', size: Number(a.totalBytes) || 0,
      w: num(a.width), h: num(a.height), sticker: a.isSticker === true }));
  const text = str(m.text).replace(/￼/g, '').trim();
  const t = react && m.associatedMessageGuid ? targetOf(m.associatedMessageGuid) : null;
  return {
    guid: str(m.guid),
    chat: chatGuid ?? (Array.isArray(m.chats) && m.chats[0]?.guid ? String(m.chats[0].guid) : null),
    kind,
    text: kind === 'event' ? eventText(m, nameOf) : text,
    subject: str(m.subject) || null,
    from_me: m.isFromMe === true,
    sender: m.isFromMe === true || !addr ? null : { address: addr, name: nameOf(addr) },
    at: Number(m.dateCreated) || 0,
    delivered_at: num(m.dateDelivered),
    read_at: num(m.dateRead),
    edited_at: num(m.dateEdited),
    unsent: !!num(m.dateRetracted),
    error: Number(m.error) || 0,
    service: serviceOf(handle?.service) ?? (chatGuid ? serviceOf(chatGuid.split(';')[0]) : null),
    attachments: atts,
    reply_to: str(m.threadOriginatorGuid) || null,
    effect: str(m.expressiveSendStyleId) || null,
    link: m.balloonBundleId === 'com.apple.messages.URLBalloonProvider' || URL_RE.test(text) ? (URL_RE.exec(text)?.[0] ?? null) : null,
    reaction: react && t ? { target: t.guid, part: t.part, type: react.type, emoji: str(m.associatedMessageEmoji) || null, remove: react.remove } : null,
  };
}

function eventText(m: Raw, nameOf: (addr: string) => string | null): string {
  const who = m.isFromMe ? 'You' : (nameOf(str(m.handle?.address)) || str(m.handle?.address) || 'Someone');
  const it = Number(m.itemType);
  const other = str(m.otherHandle?.address) || (typeof m.otherHandle === 'string' ? m.otherHandle : '');
  const otherName = other ? (nameOf(other) || other) : 'someone';
  if (it === 1) return Number(m.groupActionType) === 1 ? `${who} removed ${otherName}` : `${who} added ${otherName}`;
  if (it === 2) return m.groupTitle ? `${who} named the conversation “${m.groupTitle}”` : `${who} removed the conversation name`;
  if (it === 3) return Number(m.groupActionType) === 1 ? `${who} changed the group photo` : `${who} left the conversation`;
  return `${who} updated the conversation`;
}

export function normChat(c: Raw, nameOf: (addr: string) => string | null, extra: { unread: boolean; pinned: boolean; muted: boolean }): Chat {
  const parts: Person[] = (Array.isArray(c.participants) ? c.participants : []).map((p: Raw) => ({ address: str(p.address), name: nameOf(str(p.address)) }));
  const guid = str(c.guid);
  const is_group = Number(c.style) === 43 || parts.length > 1 || /;\+;/.test(guid);
  const custom = str(c.displayName);
  const fallback = parts.length ? parts.map((p) => p.name ? (is_group ? p.name.split(' ')[0] : p.name) : p.address).join(', ') : (str(c.chatIdentifier) || guid);
  return {
    guid, name: custom || fallback, custom_name: !!custom, is_group, participants: parts,
    service: serviceOf(guid.split(';')[0]) ?? 'iMessage',
    last: c.lastMessage ? normMessage(c.lastMessage, nameOf, guid) : null,
    ...extra,
  };
}

/* -------------------------------------------------------------------- push */

export interface PushInput {
  message: Message;
  chat: { name: string; is_group: boolean } | null;
  muted: boolean;
  viewing: boolean;
  hideText: boolean;
  enabled: boolean;
  /** How old the message is (catch-up after a reconnect may find old ones). */
  ageMs: number;
}
/** Older than this, a message found by catch-up is not pushed (it would be a stale buzz). */
export const CATCHUP_PUSH_MAX_AGE_MS = 15 * 60_000;

/** THE iMessage push rule. null = do not push, with the reason in `why`. */
export function pushDecision(i: PushInput): { push: false; why: string } | { push: true; title: string; body: string } {
  if (!i.enabled) return { push: false, why: 'push turned off' };
  if (i.message.from_me) return { push: false, why: 'sent by me' };
  if (i.message.kind === 'event') return { push: false, why: 'group event' };
  if (i.muted) return { push: false, why: 'chat muted' };
  if (i.viewing) return { push: false, why: 'Messages open in casa' };
  if (i.ageMs > CATCHUP_PUSH_MAX_AGE_MS) return { push: false, why: 'too old (caught up after a reconnect)' };
  const sender = i.message.sender?.name || i.message.sender?.address || 'Someone';
  const title = i.chat?.is_group ? `${sender} · ${i.chat.name}` : sender;
  if (i.hideText) return { push: true, title, body: 'New message' };
  const m = i.message;
  let body = m.text;
  if (m.kind === 'reaction' && m.reaction) body = `${m.reaction.remove ? 'Removed a' : 'Reacted'} ${m.reaction.emoji || TAPBACK_WORD[m.reaction.type] || 'tapback'}${m.text ? ` · ${m.text}` : ''}`;
  if (!body && m.attachments.length) body = attachmentWords(m.attachments);
  if (!body) body = 'New message';
  return { push: true, title, body: clipText(body, 180) };
}
const TAPBACK_WORD: Record<string, string> = { love: '♥', like: '👍', dislike: '👎', laugh: 'Ha ha', emphasize: '‼', question: '?' };
function attachmentWords(a: Attachment[]): string {
  const kind = (x: Attachment) => (x.sticker ? 'Sticker' : x.mime.startsWith('image/') ? 'Photo' : x.mime.startsWith('video/') ? 'Video' : x.mime.startsWith('audio/') ? 'Audio message' : 'File');
  return a.length === 1 ? kind(a[0]!) : `${a.length} attachments`;
}

/* ------------------------------------------------------------------- prefs */

export interface Prefs {
  since: number;
  lastSeenAt: number;
  readAt: Record<string, number>;
  pinned: string[];
  muted: string[];
  hideText: boolean;
  /** Push to the phone (src/push.ts). OFF by default and stored under its own key: an older `push: true` is NOT honoured (Devon, 2026-12-10: the iPhone already notifies). */
  phonePush: boolean;
}

class PrefStore {
  private path: string;
  data: Prefs;
  private timer: NodeJS.Timeout | null = null;
  constructor(dataDir: string, now: number) {
    this.path = join(dataDir, 'imessage.json');
    let d: Partial<Prefs> = {};
    try { d = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<Prefs>; } catch { /* first run */ }
    this.data = {
      since: Number(d.since) || now, lastSeenAt: Number(d.lastSeenAt) || 0,
      readAt: d.readAt && typeof d.readAt === 'object' ? d.readAt : {},
      pinned: Array.isArray(d.pinned) ? d.pinned.map(String) : [], muted: Array.isArray(d.muted) ? d.muted.map(String) : [],
      hideText: d.hideText === true, phonePush: d.phonePush === true,
    };
    try { mkdirSync(dataDir, { recursive: true }); } catch { /* */ }
  }
  save(soon = false): void {
    if (soon) { if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; this.save(); }, 2000); this.timer.unref?.(); } return; }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.path);
  }
  flush(): void { if (this.timer) { clearTimeout(this.timer); this.timer = null; this.save(); } }
}

/* ----------------------------------------------------------------- service */

export interface PushSink { sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }> }
export type Frame = Record<string, unknown> & { type: string };

export interface IMessageDeps {
  dataDir: string;
  config: () => BBConfig | null;
  push: PushSink;
  pushTo: string;
  log: (m: string) => void;
  now?: () => number;
  fetch?: typeof fetch;
  /** Status probe period (ms). */
  probeMs?: number;
  socket?: { eio?: 3 | 4; backoff?: (n: number) => number };
}

const SEARCH_SCAN = 1000;

export interface ContactAddr { address: string; label: string | null; kind: 'phone' | 'email' }
interface ContactEntry { name: string; addresses: ContactAddr[]; at?: number }
export interface ContactHit { name: string; addresses: ContactAddr[]; rank: number; recent: boolean }
function addAddr(e: ContactEntry, x: Raw, kind: 'phone' | 'email') {
  const address = str(x?.address);
  if (!address || e.addresses.some((a) => normAddress(a.address) === normAddress(address))) return;
  const label = str(x?.label).replace(/^_\$!<(.*)>!\$_$/, '$1').toLowerCase() || null;
  e.addresses.push({ address, label, kind });
}

export class IMError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const CHAT_TTL = 20_000;
const CONTACT_TTL = 10 * 60_000;
const VIEW_STALE_MS = 75_000;

export class IMessage {
  private client: BBClient | null = null;
  private socket: BBSocket | null = null;
  private cfgKey = '';
  private status: IMStatus;
  private prefs: PrefStore;
  private listeners = new Set<(f: Frame) => void>();
  private viewers = new Map<object, { visible: boolean; at: number }>();
  private chats: { at: number; list: Raw[] } | null = null;
  private contacts: { at: number; map: Map<string, string>; list: ContactEntry[] } | null = null;
  private contactsLoading: Promise<void> | null = null;
  private seen = new Set<string>();
  private typing = new Map<string, number>();
  private probeTimer: NodeJS.Timeout | null = null;
  private catching: Promise<void> | null = null;
  private now: () => number;
  /** Count of pushes made and skipped, for tests and the status card. */
  pushes = { sent: 0, skipped: 0, failed: 0, lastError: '' };

  constructor(private d: IMessageDeps) {
    this.now = d.now ?? Date.now;
    this.prefs = new PrefStore(d.dataDir, this.now());
    this.status = { state: 'connecting', reason: 'Checking the Mac…', live: false, private_api: false, helper: false, server_version: null, os_version: null, checked_at: 0, reconnect_at: null };
  }

  /* ---------------------------------------------------------- lifecycle */

  start(): void {
    void this.probe();
    this.probeTimer = setInterval(() => void this.probe(), this.d.probeMs ?? 60_000);
    this.probeTimer.unref?.();
  }
  stop(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
    this.socket?.stop();
    this.socket = null;
    this.prefs.flush();
  }

  /** The client for the current config; rebuilt (and the socket redialled) when the secret file changes. */
  private bb(): BBClient {
    const cfg = this.d.config();
    if (!cfg) {
      if (this.client) { this.socket?.stop(); this.socket = null; this.client = null; this.cfgKey = ''; }
      throw new IMError(503, 'not_configured', 'BlueBubbles is not configured on this server (secrets/bluebubbles.json).');
    }
    const key = createHash('sha256').update(`${cfg.url}\n${cfg.password}`).digest('hex');
    if (key !== this.cfgKey || !this.client) {
      this.socket?.stop();
      this.cfgKey = key;
      this.client = new BBClient(cfg, { fetch: this.d.fetch });
      this.socket = new BBSocket(cfg, {
        onOpen: () => this.onSocketOpen(),
        onClose: (why) => { this.d.log(`imessage: live link down (${why})`); this.setLive(false); },
        onEvent: (name, data) => this.onEvent(name, data),
      }, this.d.socket);
      this.socket.start();
    }
    return this.client;
  }

  /* ------------------------------------------------------------- status */

  getStatus(): IMStatus {
    const s = { ...this.status, live: this.socket?.connected === true };
    if (s.state === 'ok' && !s.live) {
      s.reconnect_at = this.socket?.nextRetryAt || null;
      return { ...s, reason: `Live updates are reconnecting${this.socket?.lastError ? ` (${this.socket.lastError})` : ''}; new messages show when you reopen a chat.` };
    }
    return s;
  }

  private setStatus(p: Partial<IMStatus>): void {
    const before = JSON.stringify(this.getStatus());
    this.status = { ...this.status, ...p, checked_at: this.now() };
    const after = this.getStatus();
    if (JSON.stringify(after) !== before) this.emit({ type: 'status', status: after });
  }
  private setLive(on: boolean): void { this.emit({ type: 'status', status: { ...this.getStatus(), live: on } }); }

  /** Ask the Mac how it is: ping, then server/info for the Private API and its helper. */
  async probe(): Promise<IMStatus> {
    let bb: BBClient;
    try { bb = this.bb(); } catch (e) {
      this.setStatus({ state: 'not_configured', reason: (e as Error).message, private_api: false, helper: false, server_version: null, os_version: null });
      return this.getStatus();
    }
    try {
      await bb.get('ping');
      const info = await bb.get<Raw>('server/info');
      const pa = info?.private_api === true;
      const helper = info?.helper_connected === true;
      const base = { private_api: pa, helper, server_version: str(info?.server_version) || null, os_version: str(info?.os_version) || null };
      if (!pa) this.setStatus({ ...base, state: 'private_api_off', reason: 'The Private API is off on the Mac: sending works, but reactions, replies, edit, unsend, typing and read receipts do not. See docs/imessage.md.' });
      else if (!helper) this.setStatus({ ...base, state: 'helper_down', reason: 'The Private API is on but its helper is not connected to Messages on the Mac (restart BlueBubbles; check SIP is off). Sending falls back to AppleScript.' });
      else this.setStatus({ ...base, state: 'ok', reason: '' });
    } catch (e) {
      this.failStatus(e);
    }
    return this.getStatus();
  }

  private failStatus(e: unknown): void {
    if (e instanceof BBError && e.kind === 'auth') this.setStatus({ state: 'auth_failed', reason: e.message });
    else if (e instanceof IMError && e.code === 'not_configured') this.setStatus({ state: 'not_configured', reason: e.message });
    else if (e instanceof BBError && (e.kind === 'unreachable' || e.kind === 'timeout')) this.setStatus({ state: 'unreachable', reason: `The Mac is unreachable: ${e.message}` });
    else if (e instanceof BBError) this.setStatus({ state: 'unreachable', reason: e.message });
  }

  /** Wrap a REST call: a link failure updates the banner and becomes a 502/503 with the reason. */
  private async run<T>(fn: (bb: BBClient) => Promise<T>): Promise<T> {
    const bb = this.bb();
    try { return await fn(bb); } catch (e) {
      if (e instanceof BBError) {
        if (e.kind !== 'http') this.failStatus(e);
        throw new IMError(e.kind === 'auth' ? 503 : 502, e.kind === 'auth' ? 'auth_failed' : e.kind === 'http' ? 'bluebubbles_error' : 'unreachable', e.message);
      }
      throw e;
    }
  }
  private get privateApi(): boolean { return this.status.private_api && this.status.helper; }
  private needPrivate(what: string): void {
    if (!this.privateApi) throw new IMError(409, 'private_api_off', `${what} needs BlueBubbles' Private API, which is off on the Mac, so casa cannot do it. Turn on the Private API in BlueBubbles on the Mac (it needs SIP disabled), or do this from Messages on the Mac. Plain texts still send.`);
  }

  /**
   * A failed SEND, in words Devon can act on. BlueBubbles' own message is kept as
   * the detail, never as the headline. `sms` = the conversation is a text
   * message (SMS) one, where the usual cause is Text Message Forwarding.
   */
  private sendFailure(e: unknown, o: { sms: boolean; number?: boolean }): unknown {
    if (!(e instanceof IMError)) return e;
    const detail = clipText(e.message.replace(/\s+/g, ' '), 200);
    if (e.code === 'unreachable') {
      if (/did not answer/.test(e.message)) return new IMError(504, 'timeout', 'The Mac took too long to answer, so it is not known whether the message went out. Look in the conversation (and Messages on the Mac) before you retry, so it is not sent twice.');
      return new IMError(502, 'unreachable', `casa cannot reach the Mac, so nothing was sent. Check that the Mac is on, awake, and that BlueBubbles is running, then Retry. (${detail})`);
    }
    if (e.code !== 'bluebubbles_error') return e;
    if (/-1743|not authori[sz]ed|automation|permission/i.test(e.message)) return new IMError(502, 'mac_permission', `macOS is blocking BlueBubbles from controlling Messages. On the Mac open System Settings → Privacy & Security → Automation and allow BlueBubbles to control Messages, then Retry. (${detail})`);
    if (o.sms) return new IMError(502, 'sms_failed', `The Mac could not send this as a text message (SMS). Most likely Text Message Forwarding is off for this Mac. On the iPhone open Settings → Messages → Text Message Forwarding and turn on this Mac, make sure Messages on the Mac is signed in, then Retry. (${detail})`);
    if (/invalid|not a valid|badly formed|can't parse|cannot parse/i.test(e.message)) return new IMError(400, 'invalid_address', `That does not look like a valid phone number or email. Check it (include the area code) and Retry. (${detail})`);
    if (o.number && /buddy|not registered|imessage|service/i.test(e.message)) return new IMError(502, 'not_imessage', `That number is not on iMessage and the Mac could not text it. Turn on Text Message Forwarding (iPhone Settings → Messages → Text Message Forwarding → this Mac) to send it as an SMS, then Retry. (${detail})`);
    return new IMError(502, 'send_failed', `The Mac refused the message. Check that Messages on the Mac is open and signed in, then Retry. (${detail})`);
  }

  /* ----------------------------------------------------------- contacts */

  nameOf = (addr: string): string | null => this.contacts?.map.get(normAddress(addr)) ?? null;

  private async loadContacts(force = false): Promise<void> {
    if (!force && this.contacts && this.now() - this.contacts.at < CONTACT_TTL) return;
    if (this.contactsLoading) return this.contactsLoading;
    this.contactsLoading = (async () => {
      try {
        // BlueBubbles returns the whole address book in one call (no paging); verified
        // against the real server. Several entries may share one person, so merge by name.
        const list = await this.run((bb) => bb.get<Raw[]>('contact'));
        const map = new Map<string, string>();
        const byName = new Map<string, ContactEntry>();
        for (const c of Array.isArray(list) ? list : []) {
          const name = str(c.displayName) || [str(c.firstName), str(c.lastName)].filter(Boolean).join(' ') || str(c.nickname);
          if (!name) continue;
          const key = name.toLowerCase();
          const e = byName.get(key) ?? { name, addresses: [] };
          for (const x of (Array.isArray(c.phoneNumbers) ? c.phoneNumbers : [])) addAddr(e, x, 'phone');
          for (const x of (Array.isArray(c.emails) ? c.emails : [])) addAddr(e, x, 'email');
          byName.set(key, e);
        }
        for (const e of byName.values()) for (const a of e.addresses) map.set(normAddress(a.address), e.name);
        this.contacts = { at: this.now(), map, list: [...byName.values()] };
      } catch (e) {
        // Contacts are a nicety: without them, addresses show. Keep the old map.
        this.d.log(`imessage: contacts unavailable (${(e as Error).message})`);
        if (!this.contacts) this.contacts = { at: this.now() - CONTACT_TTL + 60_000, map: new Map(), list: [] };
      }
    })().finally(() => { this.contactsLoading = null; });
    return this.contactsLoading;
  }

  /** People to message: address-book contacts plus people already texted (1:1 chats) who
   *  are not in the address book. Empty query = recents. Ranked: name prefix, word start,
   *  substring, then address digits. One result per person with every address. */
  async searchContacts(q: string, force = false): Promise<ContactHit[]> {
    await this.loadContacts(force);
    let chats: Raw[] = [];
    try { chats = await this.rawChats(); } catch { /* recents are optional */ }
    const recent = new Map<string, { at: number; address: string }>();
    const known = new Set<string>(this.contacts?.map.keys() ?? []);
    const strangers: ContactEntry[] = [];
    for (const c of chats) {
      const parts: Raw[] = Array.isArray(c.participants) ? c.participants : [];
      if (parts.length !== 1 || c.isArchived) continue;
      const address = str(parts[0]?.address);
      if (!address) continue;
      const at = Number(c.lastMessage?.dateCreated) || 0;
      const name = this.nameOf(address);
      if (name) recent.set(name.toLowerCase(), { at, address });
      else if (!known.has(normAddress(address))) { known.add(normAddress(address)); strangers.push({ name: address, addresses: [{ address, label: null, kind: address.includes('@') ? 'email' : 'phone' }], at }); }
    }
    const all: ContactEntry[] = [...(this.contacts?.list ?? []), ...strangers];
    const n = q.trim().toLowerCase();
    const hit = (e: ContactEntry, rank: number, at = 0): ContactHit => ({ name: e.name, addresses: e.addresses, rank, recent: at > 0 });
    if (!n) {
      return all.map((e) => ({ e, at: e.at ?? recent.get(e.name.toLowerCase())?.at ?? 0 })).filter((x) => x.at > 0)
        .sort((a, b) => b.at - a.at).slice(0, 12).map((x) => hit(x.e, 0, x.at));
    }
    const digits = n.replace(/\D/g, '');
    const toks = n.split(/\s+/).filter(Boolean);
    const out: ContactHit[] = [];
    for (const e of all) {
      const name = e.name.toLowerCase();
      const words = name.split(/[\s.\-_@]+/).filter(Boolean);
      let rank = Infinity;
      if (name.startsWith(n)) rank = 0;
      else if (toks.every((t) => words.some((w) => w.startsWith(t)))) rank = words[0]?.startsWith(toks[0]!) ? 1 : 2;
      else if (name.includes(n)) rank = 4;
      else if (e.addresses.some((a) => a.address.toLowerCase().includes(n) || (digits.length >= 3 && a.address.replace(/\D/g, '').includes(digits)))) rank = 5;
      if (rank === Infinity) continue;
      out.push(hit(e, rank, e.at ?? recent.get(name)?.at ?? 0));
    }
    return out.sort((a, b) => a.rank - b.rank || Number(b.recent) - Number(a.recent) || a.name.localeCompare(b.name)).slice(0, 40);
  }

  async availability(address: string): Promise<{ imessage: boolean | null }> {
    try {
      const r = await this.run((bb) => bb.get<Raw>('handle/availability/imessage', { address }));
      return { imessage: typeof r?.available === 'boolean' ? r.available : null };
    } catch (e) {
      if (e instanceof IMError && e.code === 'bluebubbles_error') return { imessage: null };
      throw e;
    }
  }

  /* -------------------------------------------------------------- chats */

  private extra(guid: string, last: Message | null, bbUnread?: unknown) {
    const p = this.prefs.data;
    const readAt = p.readAt[guid] ?? p.since;
    const unread = !!last && !last.from_me && last.kind !== 'event' && last.at > readAt && bbUnread !== false;
    return { unread, pinned: p.pinned.includes(guid), muted: p.muted.includes(guid) };
  }

  private async rawChats(force = false): Promise<Raw[]> {
    if (!force && this.chats && this.now() - this.chats.at < CHAT_TTL) return this.chats.list;
    const list = await this.run((bb) => bb.post<Raw[]>('chat/query', { limit: 200, offset: 0, with: ['lastMessage', 'participants'], sort: 'lastmessage' }));
    if (!Array.isArray(list)) throw new IMError(502, 'bluebubbles_error', 'BlueBubbles chat/query did not return a list');
    this.chats = { at: this.now(), list };
    return list;
  }

  private chatOf(c: Raw): Chat {
    const last = c.lastMessage ? normMessage(c.lastMessage, this.nameOf, str(c.guid)) : null;
    return normChat(c, this.nameOf, this.extra(str(c.guid), last, c.hasUnreadMessage));
  }

  async listChats(force = false): Promise<Chat[]> {
    await this.loadContacts();
    const list = (await this.rawChats(force)).filter((c) => !c.isArchived).map((c) => this.chatOf(c));
    return list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.last?.at ?? 0) - (a.last?.at ?? 0));
  }

  async chat(guid: string): Promise<Chat> {
    await this.loadContacts();
    const hit = (await this.rawChats()).find((c) => c.guid === guid);
    if (hit) return this.chatOf(hit);
    const c = await this.run((bb) => bb.get<Raw>(`chat/${encodeURIComponent(guid)}`, { with: 'participants,lastmessage' }));
    if (!c?.guid) throw new IMError(404, 'not_found', 'No such conversation');
    return this.chatOf(c);
  }

  /** A page of a thread, newest first: `before` (ms) pages back. */
  async messages(guid: string, o: { before?: number; limit?: number } = {}): Promise<{ messages: Message[]; more: boolean }> {
    await this.loadContacts();
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
    const list = await this.run((bb) => bb.get<Raw[]>(`chat/${encodeURIComponent(guid)}/message`, {
      limit, offset: 0, sort: 'DESC', with: 'attachment,handle', before: o.before && o.before > 0 ? o.before : undefined,
    }));
    const msgs = (Array.isArray(list) ? list : []).map((m) => normMessage(m, this.nameOf, guid));
    for (const m of msgs) this.seen.add(m.guid);
    return { messages: msgs, more: msgs.length >= limit };
  }

  async search(q: string, limit = 50): Promise<Message[]> {
    const term = q.trim();
    if (term.length < 2) return [];
    await this.loadContacts();
    // SQL LIKE only sees message.text, which macOS 13+ leaves NULL for most messages (the body is
    // in attributedBody, which BlueBubbles' where-clause cannot query; verified on a real server:
    // 2 of 6 messages had text). So also scan the newest messages and match their decoded text here.
    const like = `%${term.replace(/[%_]/g, '')}%`;
    const [byText, recent] = await this.run(async (bb) => Promise.all([
      bb.post<Raw[]>('message/query', {
        limit: Math.min(limit, 100), offset: 0, sort: 'DESC', with: ['chat', 'handle', 'attachment'],
        where: [{ statement: 'message.text LIKE :term', args: { term: like } }],
      }),
      bb.post<Raw[]>('message/query', { limit: SEARCH_SCAN, offset: 0, sort: 'DESC', with: ['chat', 'handle', 'attachment'] }),
    ]));
    const needle = term.toLowerCase();
    const seen = new Set<string>();
    const out: Message[] = [];
    for (const raw of [...(Array.isArray(byText) ? byText : []), ...(Array.isArray(recent) ? recent : [])]) {
      const m = normMessage(raw, this.nameOf);
      if (seen.has(m.guid) || !(m.text ?? '').toLowerCase().includes(needle)) continue;
      seen.add(m.guid); out.push(m);
    }
    return out.sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /* -------------------------------------------------------------- write */

  private method(): 'private-api' | 'apple-script' { return this.privateApi ? 'private-api' : 'apple-script'; }

  async sendText(guid: string, b: { text?: unknown; reply_to?: unknown; part?: unknown; effect?: unknown; subject?: unknown }): Promise<Message> {
    const text = typeof b.text === 'string' ? b.text : '';
    if (!text.trim()) throw new IMError(400, 'invalid', 'Nothing to send');
    if (text.length > 20_000) throw new IMError(400, 'invalid', 'That message is too long');
    const body: Raw = { chatGuid: guid, tempGuid: `temp-${randomUUID()}`, message: text, method: this.method() };
    if (b.reply_to || b.effect || b.subject) this.needPrivate(b.reply_to ? 'Replying in a thread' : b.effect ? 'A send effect' : 'A subject line');
    if (typeof b.reply_to === 'string' && b.reply_to) { body.selectedMessageGuid = b.reply_to; body.partIndex = Number(b.part) || 0; }
    if (typeof b.effect === 'string' && /^com\.apple\.[\w.]+$/.test(b.effect)) body.effectId = b.effect;
    if (typeof b.subject === 'string' && b.subject.trim()) body.subject = clipText(b.subject, 200, '');
    const m = await this.run((bb) => bb.post<Raw>('message/text', body)).catch((e) => { throw this.sendFailure(e, { sms: /^(SMS|RCS)/i.test(guid) }); });
    this.chats = null;
    return normMessage(m ?? {}, this.nameOf, guid);
  }

  async sendAttachment(guid: string, file: { name: string; type: string; data: Buffer }): Promise<Message> {
    const fd = new FormData();
    fd.set('chatGuid', guid);
    fd.set('tempGuid', `temp-${randomUUID()}`);
    fd.set('name', file.name);
    fd.set('method', this.method());
    fd.set('attachment', new Blob([new Uint8Array(file.data)], { type: file.type || 'application/octet-stream' }), file.name);
    const r = await this.run((bb) => bb.raw('message/attachment', { method: 'POST', body: fd, timeoutMs: 120_000 })).catch((e) => { throw this.sendFailure(e, { sms: /^(SMS|RCS)/i.test(guid) }); });
    const j = await r.json().catch(() => ({})) as { data?: Raw };
    this.chats = null;
    return normMessage(j.data ?? {}, this.nameOf, guid);
  }

  async react(guid: string, b: { target?: unknown; type?: unknown; part?: unknown; remove?: unknown }): Promise<void> {
    this.needPrivate('A tapback');
    const type = String(b.type ?? '');
    if (!REACTIONS.slice(0, 6).includes(type)) throw new IMError(400, 'invalid', 'Unknown tapback');
    if (typeof b.target !== 'string' || !b.target) throw new IMError(400, 'invalid', 'Which message?');
    await this.run((bb) => bb.post('message/react', { chatGuid: guid, selectedMessageGuid: b.target, reaction: b.remove ? `-${type}` : type, partIndex: Number(b.part) || 0 }));
  }

  async edit(msg: string, text: unknown, part: unknown): Promise<void> {
    this.needPrivate('Editing');
    if (typeof text !== 'string' || !text.trim()) throw new IMError(400, 'invalid', 'The new text is empty');
    await this.run((bb) => bb.post(`message/${encodeURIComponent(msg)}/edit`, { editedMessage: text, backwardsCompatibilityMessage: `Edited to “${text}”`, partIndex: Number(part) || 0 }));
  }

  async unsend(msg: string, part: unknown): Promise<void> {
    this.needPrivate('Unsend');
    await this.run((bb) => bb.post(`message/${encodeURIComponent(msg)}/unsend`, { partIndex: Number(part) || 0 }));
  }

  /** casa's own read mark always lands. `remote` says whether the Mac was told too (that is what clears the iPhone's notification);
   *  when it was not, `why` says so, so the page can show it instead of pretending (never a silent success). */
  async markRead(guid: string): Promise<{ remote: boolean; why?: string }> {
    this.prefs.data.readAt[guid] = this.now();
    this.prefs.save(true);
    this.emit({ type: 'read', chat: guid });
    if (!this.privateApi) return { remote: false, why: 'private_api_off' };
    try {
      await this.run((bb) => bb.post(`chat/${encodeURIComponent(guid)}/read`));
      return { remote: true };
    } catch (e) {
      this.d.log(`imessage: mark read on the Mac failed (${(e as Error).message})`);
      return { remote: false, why: 'mac_refused' };
    }
  }

  async typingSignal(guid: string, on: boolean): Promise<void> {
    if (!this.privateApi) return;   // quietly nothing: typing is best effort, the banner already says why
    await this.run((bb) => (on ? bb.post(`chat/${encodeURIComponent(guid)}/typing`) : bb.del(`chat/${encodeURIComponent(guid)}/typing`)));
  }

  async newChat(b: { addresses?: unknown; text?: unknown; service?: unknown }): Promise<Chat> {
    const addrs = Array.isArray(b.addresses) ? b.addresses.map(String).map((s) => s.trim()).filter(Boolean) : [];
    if (!addrs.length || addrs.length > 30) throw new IMError(400, 'invalid', 'Add at least one recipient');
    const text = typeof b.text === 'string' ? b.text : '';
    if (!text.trim()) throw new IMError(400, 'invalid', 'Write the first message');
    // The Mac decides: a number that is not on iMessage goes out as an SMS
    // (needs Text Message Forwarding), an unknown answer is tried as iMessage.
    const avail = await Promise.all(addrs.map((a) => this.availability(a).then((r) => r.imessage))).catch((e) => { throw this.sendFailure(e, { sms: false }); });
    const isEmail = (a: string) => a.includes('@');
    if (addrs.length > 1) {
      const off = addrs.filter((_a, i) => avail[i] === false);
      if (off.length) throw new IMError(409, 'sms_group', `${off.join(', ')} ${off.length > 1 ? 'are' : 'is'} not on iMessage, and a group text (MMS) cannot be sent from casa. Message ${off.length > 1 ? 'them' : 'that person'} on their own, or remove them from the group.`);
    }
    if (addrs.length === 1 && avail[0] === false && isEmail(addrs[0]!)) throw new IMError(409, 'not_imessage', `${addrs[0]} is not on iMessage, and an email address cannot receive a text message. Use their phone number instead.`);
    const service = addrs.length === 1 && (avail[0] === false || (avail[0] === null && b.service === 'SMS')) ? 'SMS' : 'iMessage';
    const c = await this.run((bb) => bb.post<Raw>('chat/new', { addresses: addrs, message: text, method: this.method(), service, tempGuid: `temp-${randomUUID()}` }))
      .catch((e) => { throw this.sendFailure(e, { sms: service === 'SMS', number: addrs.some((a) => !isEmail(a)) }); });
    this.chats = null;
    if (!c?.guid) throw new IMError(502, 'bluebubbles_error', 'BlueBubbles did not return the new conversation');
    return this.chatOf(c);
  }

  /* -------------------------------------------------------------- prefs */

  settings() { const p = this.prefs.data; return { hide_text: p.hideText, push: p.phonePush, push_to: this.d.pushTo }; }
  setSettings(b: { hide_text?: unknown; push?: unknown }) {
    if (typeof b.hide_text === 'boolean') this.prefs.data.hideText = b.hide_text;
    if (typeof b.push === 'boolean') this.prefs.data.phonePush = b.push;
    this.prefs.save();
    return this.settings();
  }
  setChatPref(guid: string, b: { pinned?: unknown; muted?: unknown }) {
    const p = this.prefs.data;
    const flip = (list: string[], on: unknown) => (on === true ? [...new Set([...list, guid])] : on === false ? list.filter((g) => g !== guid) : list);
    p.pinned = flip(p.pinned, b.pinned);
    p.muted = flip(p.muted, b.muted);
    this.prefs.save();
    this.emit({ type: 'chatpref', chat: guid, pinned: p.pinned.includes(guid), muted: p.muted.includes(guid) });
    return { pinned: p.pinned.includes(guid), muted: p.muted.includes(guid) };
  }
  typingNow(): string[] {
    const t = this.now();
    return [...this.typing].filter(([, until]) => until > t).map(([g]) => g);
  }

  /* ---------------------------------------------------- attachments */

  attachment(guid: string, o: { width?: number } = {}): Promise<Response> {
    return this.run((bb) => bb.raw(`attachment/${encodeURIComponent(guid)}/download`, { query: o.width ? { width: o.width, quality: 'better' } : {}, timeoutMs: 120_000 }));
  }
  async attachmentInfo(guid: string): Promise<{ mime: string; name: string; size: number }> {
    const a = await this.run((bb) => bb.get<Raw>(`attachment/${encodeURIComponent(guid)}`));
    return { mime: str(a?.mimeType) || 'application/octet-stream', name: str(a?.transferName) || 'attachment', size: Number(a?.totalBytes) || 0 };
  }

  /* -------------------------------------------------- realtime + viewers */

  subscribe(fn: (f: Frame) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(f: Frame): void { for (const l of this.listeners) { try { l(f); } catch { /* one bad socket must not stop the rest */ } } }

  /** A page reports whether Messages is on screen (visible tab, view open). */
  setViewer(key: object, visible: boolean): void { this.viewers.set(key, { visible, at: this.now() }); }
  dropViewer(key: object): void { this.viewers.delete(key); }
  viewing(): boolean {
    const t = this.now();
    for (const v of this.viewers.values()) if (v.visible && t - v.at < VIEW_STALE_MS) return true;
    return false;
  }

  private onSocketOpen(): void {
    this.d.log('imessage: live link up');
    this.setLive(true);
    void this.catchUp();
    void this.probe();
  }

  /** Everything since the last message seen, through the same path as a live one. */
  catchUp(): Promise<void> {
    if (this.catching) return this.catching;
    this.catching = (async () => {
      const p = this.prefs.data;
      try {
        if (!p.lastSeenAt) { p.lastSeenAt = this.now(); this.prefs.save(true); return; }
        await this.loadContacts();
        const list = await this.run((bb) => bb.post<Raw[]>('message/query', {
          limit: 500, offset: 0, sort: 'ASC', after: p.lastSeenAt - 1000, with: ['chat', 'chat.participants', 'handle', 'attachment'],
        }));
        let n = 0;
        for (const m of Array.isArray(list) ? list : []) if (await this.incoming(m, true)) n++;
        if (n) { this.d.log(`imessage: caught up ${n} message(s) after reconnect`); this.chats = null; this.emit({ type: 'refresh' }); }
      } catch (e) {
        this.d.log(`imessage: catch-up failed (${(e as Error).message})`);
      }
    })().finally(() => { this.catching = null; });
    return this.catching;
  }

  /** One new message (live or caught up). Returns true when it was new to us. */
  private async incoming(m: Raw, catchUp: boolean): Promise<boolean> {
    const guid = str(m?.guid);
    if (!guid || this.seen.has(guid)) return false;
    this.seen.add(guid);
    if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2500));
    const at = Number(m.dateCreated) || this.now();
    if (at > this.prefs.data.lastSeenAt) { this.prefs.data.lastSeenAt = at; this.prefs.save(true); }
    const msg = normMessage(m, this.nameOf);
    const chatGuid = msg.chat;
    let chat: Chat | null = null;
    if (chatGuid) {
      const raw = this.chats?.list.find((c) => c.guid === chatGuid) ?? (Array.isArray(m.chats) ? m.chats[0] : null);
      if (raw) {
        if (this.chats) {
          const i = this.chats.list.findIndex((c) => c.guid === chatGuid);
          const merged = { ...(i >= 0 ? this.chats.list[i] : raw), lastMessage: m };
          if (i >= 0) this.chats.list.splice(i, 1);
          this.chats.list.unshift(merged);
          chat = this.chatOf(merged);
        } else chat = this.chatOf({ ...raw, lastMessage: m });
      } else this.chats = null;
    }
    if (chatGuid) this.typing.delete(chatGuid);
    this.emit({ type: 'message', message: msg, chat });
    if (msg.from_me) return true;
    const d = pushDecision({
      message: msg, chat, muted: !!chatGuid && this.prefs.data.muted.includes(chatGuid), viewing: this.viewing(),
      hideText: this.prefs.data.hideText, enabled: this.prefs.data.phonePush, ageMs: catchUp ? this.now() - at : 0,
    });
    if (!d.push) { this.pushes.skipped++; return true; }
    const payload = { aps: { alert: { title: d.title, body: d.body }, sound: 'default', 'thread-id': `imessage-${chatGuid ?? 'x'}` }, casa_url: `casa://imessage/${encodeURIComponent(chatGuid ?? '')}` };
    try {
      const r = await this.d.push.sendToUser(this.d.pushTo, payload);
      if (r.sent > 0) this.pushes.sent++;
      else { this.pushes.failed++; this.pushes.lastError = r.errors.join('; ').slice(0, 200); this.d.log(`imessage: push not delivered (${this.pushes.lastError})`); }
    } catch (e) { this.pushes.failed++; this.pushes.lastError = (e as Error).message; }
    return true;
  }

  private onEvent(name: string, data: unknown): void {
    const d = (data ?? {}) as Raw;
    switch (name) {
      case 'new-message': void this.incoming(d, false).catch((e) => this.d.log(`imessage: new-message failed (${(e as Error).message})`)); break;
      case 'updated-message': {
        const msg = normMessage(d, this.nameOf);
        if (this.chats && msg.chat) { const c = this.chats.list.find((x) => x.guid === msg.chat); if (c && c.lastMessage?.guid === msg.guid) c.lastMessage = d; }
        this.emit({ type: 'updated', message: msg });
        break;
      }
      case 'message-send-error': this.emit({ type: 'send_error', message: normMessage(d, this.nameOf) }); break;
      case 'typing-indicator': {
        const chat = str(d.guid);
        if (!chat) break;
        if (d.display) this.typing.set(chat, this.now() + 15_000); else this.typing.delete(chat);
        this.emit({ type: 'typing', chat, on: d.display === true });
        break;
      }
      case 'chat-read-status-changed': {
        const chat = str(d.chatGuid);
        if (chat && d.read !== false) { this.prefs.data.readAt[chat] = this.now(); this.prefs.save(true); this.emit({ type: 'read', chat }); }
        break;
      }
      case 'group-name-change': case 'participant-added': case 'participant-removed': case 'participant-left': case 'group-icon-changed': case 'chat-updated':
        this.chats = null;
        if (d.guid && Number(d.itemType) > 0) void this.incoming(d, false).catch(() => {});
        else this.emit({ type: 'refresh' });
        break;
      default: break;
    }
  }
}
