/*
 * Chats opened recently, kept in memory so switching back to one paints at
 * once (Devon, 2026-12-03: "switching between chats is laggy while the chat
 * loads in"). Each open used to start from nothing: an empty page while the
 * newest 2000 events (2-4 MB for a manager) came down and were rendered.
 *
 * A snapshot is what the page READ, never what it decided: events, the seq
 * it reached, where "Earlier" starts, and the session row/team/commands that
 * came with them. Pending approvals are deliberately left out: an answer
 * card must only ever come from the server's current list, so a reopened chat
 * shows its cards after the catch-up read, never from memory.
 *
 * The page catches up from `lastSeq` right after painting the snapshot (a
 * few events, or a fresh newest page when it missed more than a page).
 */

/** The newest events a chat opens on, and how many "Earlier" reads at a time. */
export const OPEN_PAGE = 300;
export const EARLIER_PAGE = 500;
/** Chats kept, and the most events one keeps (older ones go; "Earlier" reads them again). */
export const CHATS_MAX = 8;
export const EVENTS_MAX = 1500;

export class ChatCache {
  constructor(max = CHATS_MAX, events = EVENTS_MAX) { this.max = max; this.cap = events; this.m = new Map(); }

  /** Remember `sid`'s state; the newest use goes last, the oldest chat beyond `max` is dropped. */
  put(sid, s) {
    if (!sid || !s || !Array.isArray(s.events)) return;
    let { events, earlier } = s;
    if (events.length > this.cap) { events = events.slice(-this.cap); earlier = events[0].seq; }
    this.m.delete(sid);
    this.m.set(sid, {
      events, lastSeq: s.lastSeq || 0, earlier: earlier || 0,
      session: s.session || null, team: s.team || null, commands: s.commands || [], online: !!s.online,
    });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value);
  }

  /** A copy of what was kept for `sid` (its events array is the page's own from here on), or null. */
  get(sid) {
    const s = this.m.get(sid);
    if (!s) return null;
    this.m.delete(sid); this.m.set(sid, s);
    return { ...s, events: s.events.slice() };
  }

  drop(sid) { this.m.delete(sid); }
  get size() { return this.m.size; }
}

/** The query a chat's catch-up read sends: newest OPEN_PAGE after `after`. */
export const syncQuery = (after) => `?after=${Math.max(0, after | 0)}&limit=${OPEN_PAGE}`;
export const earlierQuery = (before) => `?before=${Math.max(0, before | 0)}&limit=${EARLIER_PAGE}`;
