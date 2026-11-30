/**
 * Telling an open Map that a point just landed.
 *
 * THE HOLE THIS FILLS. `WS /api/v1/stream` carries raw Home Assistant states,
 * filtered by role, and no People/Map data of any kind. The browser leans on
 * that: `web/assets/map-view.js` re-reads `/api/v1/people` 250 ms after a
 * `person.*` or `device_tracker.*` frame, and otherwise waits out a 20-second
 * poll. Two holes make that useless for casa's own collector:
 *
 *   · `device_tracker` is not in the `member` role's `allow_domains`, so a
 *     member viewer never sees a tracker frame — that is Miley and anyone whose
 *     position comes from a collar rather than a `person.*` entity;
 *   · a `casa:ios` point never goes through Home Assistant AT ALL (the mirror
 *     is `CASA_LOCATION_PUSH_HA`, which is off and staying off — six presence
 *     automations key off HA and one of them opens the garage door), so it
 *     generates no frame of any kind, for any role.
 *
 * The result was that during a drive the dot only moved on the 20-second poll.
 *
 * WHAT WAS CONSIDERED AND REJECTED: widening `device_tracker` into the member
 * role's `allow_domains`. That would hand every member a pile of raw tracker
 * entities on `/api/v1/states` and the live stream to fix a repaint, which is
 * the opposite of what the policy layer is for. So the push is casa's own and
 * carries person KEYS the viewer is already allowed to see — nothing new is
 * readable because of this file.
 *
 * THREE RULES:
 *
 *  1. **It is an optimisation, never a dependency.** The 20-second poll stays
 *     exactly as it was. A client that misses a frame, or whose socket is down,
 *     still converges — so this file is allowed to drop a nudge and is never
 *     allowed to be the only way the Map learns anything.
 *  2. **One nudge per flush, not one per row.** A phone draining a 200-point
 *     backlog calls `touch()` 200 times inside one request; a drive at a
 *     10-second cadence calls it ~6 times a minute. Both must come out as one
 *     frame per flush window per client.
 *  3. **The existing visibility rule, unchanged.** A viewer is told about a
 *     person only when the `people` surface is open to their role AND that
 *     person's `visible_to` includes it — the same two gates `maySeePerson()`
 *     applies in src/routes.ts. There is no third rule here and there must not
 *     be one: the day the two disagree, the one nobody is looking at is wrong.
 */

/** Long enough to collapse a batch and a burst, short enough to be invisible.
 *  The browser debounces another 250 ms on top before it re-reads. */
export const NUDGE_COALESCE_MS = 500;

/** What goes on the wire. A new `type`, so an older cached page — which only
 *  ever looks at `snapshot` and `state` — ignores it instead of breaking. */
export interface NudgeFrame {
  type: 'people';
  /** The person keys that changed, filtered to what THIS viewer may see. */
  keys: string[];
  at: number;
}

/** What the filter needs to know about one viewer. Both halves come from the
 *  live policy and the live roster; nothing is cached across flushes. */
export interface NudgeViewer {
  /** `canSurface(policy, role, 'people').allow`. */
  surfaceAllowed: boolean;
  /** `people.visibleTo(role)` keys. */
  visible: readonly string[];
}

/**
 * Which of these keys this viewer may be told about. Possibly none.
 *
 * Deliberately a pure function with no sockets in it, so the decision that
 * matters can be tested directly and in both directions — a filter that
 * returns `[]` because it was handed nothing reads exactly like a filter that
 * is working, and this project has shipped that bug more than once.
 */
export function nudgeFor(changed: readonly string[], viewer: NudgeViewer): string[] {
  if (!viewer || viewer.surfaceAllowed !== true) return [];
  const allowed = new Set(viewer.visible ?? []);
  const out = new Set<string>();
  for (const k of changed) {
    if (typeof k === 'string' && k !== '' && allowed.has(k)) out.add(k);
  }
  return [...out].sort();
}

/**
 * Send one frame to every client that may have one. Returns how many got it.
 *
 * The fan-out lives here rather than inline in src/server.ts so that a test can
 * run the REAL loop over fake sockets with the real policy and the real roster
 * behind `viewer` — which is the only way to prove the filter filters rather
 * than proving that a helper nothing calls would have filtered. The count comes
 * back for the same reason: "nobody was nudged" has to be assertable as a
 * number, not inferred from an empty list of sends.
 */
export function fanOut<C>(
  keys: readonly string[],
  clients: Iterable<C>,
  deps: {
    /** False for a socket that is not open. */
    ready: (c: C) => boolean;
    viewer: (c: C) => NudgeViewer;
    send: (c: C, frame: NudgeFrame) => void;
    now?: () => number;
  },
): number {
  if (!keys.length) return 0;
  const at = (deps.now ?? Date.now)();
  let sent = 0;
  for (const c of clients) {
    if (!deps.ready(c)) continue;
    const mine = nudgeFor(keys, deps.viewer(c));
    if (mine.length === 0) continue;
    /* One dead socket must not stop the rest of the household being told. */
    try {
      deps.send(c, { type: 'people', keys: mine, at });
      sent++;
    } catch { /* the socket is gone; the client's own poll covers it */ }
  }
  return sent;
}

/**
 * The coalescer. `touch()` as often as you like; the listener fires once per
 * window with the set of keys that accumulated.
 *
 * A set, not a queue: 200 points for one person are one key. The timer is
 * `unref()`ed so a pending flush cannot hold a shutdown open, and `stop()`
 * DROPS whatever is pending rather than flushing it — a nudge delivered after
 * the sockets have closed is noise, and the client's poll is the floor.
 */
export class MapNudge {
  private dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listener: ((keys: string[]) => void) | null = null;

  constructor(private readonly windowMs = NUDGE_COALESCE_MS) {}

  /** At most one listener: there is exactly one Map fan-out in a server, and a
   *  second subscriber would be a second copy of the visibility rule. */
  onFlush(fn: (keys: string[]) => void): void {
    this.listener = fn;
  }

  touch(person: string): void {
    if (typeof person !== 'string' || person === '') return;
    this.dirty.add(person);
    if (this.timer !== null) return;
    const t = setTimeout(() => this.flush(), this.windowMs);
    t.unref?.();
    this.timer = t;
  }

  /** Fire now. Exported for tests and for `stop()`; nothing else calls it. */
  flush(): string[] {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.dirty.size === 0) return [];
    const keys = [...this.dirty].sort();
    this.dirty = new Set();
    /* A throwing listener must not leave the coalescer wedged with a live timer
       and a dirty set — the next touch() would then never schedule. */
    try { this.listener?.(keys); } catch { /* reported by the caller's logger */ }
    return keys;
  }

  /** How many keys are waiting. For tests and for a health line. */
  pending(): number {
    return this.dirty.size;
  }

  stop(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.dirty = new Set();
    this.listener = null;
  }
}
