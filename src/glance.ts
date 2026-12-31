/**
 * THE GLANCE: "Vida · at Work since 8:12 · 54%", "Miley · Home · 41%".
 *
 * What CasaHub's Home Screen / Lock Screen widgets and its Siri intents read
 * (docs/ios-bundle.md, map-review B2/B8). One small JSON, per viewer, built
 * from exactly the rows GET /api/v1/people would give that viewer — the same
 * `people` surface and the same `visible_to` rule — and nothing finer: no
 * coordinates, no street, no accuracy. A person the viewer cannot see does
 * not appear at all.
 *
 * PARTNER-CENTRIC ORDER. A widget has room for one or two lines and the
 * person holding the phone already knows where they are, so: the other
 * people first, then trackers (Miley), then me.
 *
 * FAIL VISIBLY. A stale reading says "as of 6:02"; a silence says "no data
 * since 10:04 PM"; a pause says "sharing paused". Never a confident place on
 * old data. The widget adds its own "as of" when its cached copy is old.
 *
 * The words are built here, once, so the widget, the lock screen and Siri
 * cannot drift apart and so they are tested. `line_private` is the lock
 * screen's "hide place names" variant: Home stays Home (it is not news to
 * anyone holding the phone), every other saved place becomes "Out".
 */
import type { PersonLive } from './people.js';

export interface GlanceEta {
  /** Rounded minutes, always shown with "~". Null when no honest number exists. */
  eta_min: number | null;
  speed_mph: number | null;
  /** The fix the numbers came from. */
  updated_ms: number;
  /** Where to: "Home", or a person's first name for "on my way". */
  to: string;
  /** Deliberately shared by the person (B3), rather than inferred (B1). */
  shared: boolean;
}

export interface GlanceItem {
  key: string;
  name: string;
  kind: 'person' | 'tracker';
  is_me: boolean;
  /** home | away | unknown | paused | offline | <place name>, as the Map's state, plus paused and offline. */
  state: string;
  place_name: string | null;
  since_ms: number | null;
  last_ms: number | null;
  battery: number | null;
  stale: boolean;
  heading_home: GlanceEta | null;
  line: string;
  line_private: string;
  /** Siri: "Where's Vida?" */
  say_where: string;
  /** Siri: "When will Vida be home?" */
  say_home: string;
}

export const firstName = (name: string): string => String(name ?? '').trim().split(/\s+/)[0] || String(name ?? '');

export function clockFmt(tz: string): (ms: number, now: number) => string {
  const time = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' });
  return (ms, now) => {
    // "8:12" today; "Mon 8:12" for anything older than 18 h. AM/PM is
    // dropped for the compact widget line, as the example in the brief.
    const t = time.format(new Date(ms)).replace(/\s?[AP]M$/, '');
    return now - ms > 18 * 3_600_000 ? `${day.format(new Date(ms))} ${t}` : t;
  };
}

const pct = (b: number | null): string => (b == null || !Number.isFinite(b) ? '' : ` · ${Math.round(b)}%`);

function etaWords(e: GlanceEta): string {
  const parts = [e.eta_min != null ? `~${e.eta_min} min` : null, e.speed_mph != null ? `${e.speed_mph} mph` : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'on the way';
}

/** One row's words. Pure. */
export function glanceItem(x: PersonLive, opts: {
  isMe: boolean; now: number; clock: (ms: number, now: number) => string; eta: GlanceEta | null;
  /** Phone health's one plain line ("Vida's phone is offline since yesterday at 3:12 PM"), or null/absent: normal. */
  offline?: string | null;
}): GlanceItem {
  const { now, clock } = opts;
  /* No age on a lock-screen line, so a reading over 3 h old is left out rather than shown as current. */
  const battery = x.battery_at != null && now - x.battery_at < 3 * 3_600_000 ? x.battery : null;
  const first = firstName(x.name);
  const home = x.state === 'home';
  const atPlace = !!x.place_id && !home && !x.gap && x.state !== 'unknown';
  const since = x.since_ms != null ? ` since ${clock(x.since_ms, now)}` : '';
  const asOf = x.stale && !x.held && x.last_ms != null ? ` · as of ${clock(x.last_ms, now)}` : '';
  // Held at an unsaved stop (armed departure geofence): "resting since", not "out since" the last place.
  const rest = x.held && x.held_by === 'departure' && x.rest_since_ms != null ? x.rest_since_ms : null;
  // A heading-home ETA is only ever offered on a FRESH reading.
  const eta = x.paused || x.stale ? null : opts.eta;
  // Outside a saved place: "Near Oshkosh, WI" (src/area-names.ts). Never while paused.
  const area = !x.paused && !x.place_id && x.area && x.area.band !== 'none' ? x.area : null;

  let where: string; let wherePriv: string; let state = x.state;
  const offline = !x.paused && !opts.isMe && opts.offline ? opts.offline : null;
  if (x.paused) {
    state = 'paused';
    where = wherePriv = 'Sharing paused';
  } else if (offline) {
    state = 'offline';
    where = wherePriv = offline;
  } else if (x.state === 'unknown' || x.last_ms == null) {
    state = 'unknown';
    where = wherePriv = x.last_ms != null ? `No data since ${clock(x.last_ms, now)}` : 'No location yet';
  } else if (eta) {
    where = wherePriv = eta.shared ? `On the way to ${eta.to} · ${etaWords(eta)}` : `Heading home · ${etaWords(eta)}`;
  } else if (home) {
    where = wherePriv = `Home${since}`;
  } else if (atPlace) {
    where = `at ${x.place_name ?? x.state}${since}`;
    wherePriv = `Out${since}`;
  } else if (rest) {
    where = area ? `${area.label} since ${clock(rest, now)}` : `Here since ${clock(rest, now)}`;
    wherePriv = `Out since ${clock(rest, now)}`;
  } else {
    // The lock screen's private line never names an area either: "Out".
    where = area ? `${area.label}${since}` : `Out${since}`;
    wherePriv = `Out${since}`;
  }
  const tail = offline ? '' : `${x.paused || state === 'unknown' ? '' : asOf}${pct(battery)}`;

  let sayWhere: string;
  if (x.paused) sayWhere = `${first} has paused location sharing.`;
  else if (offline) sayWhere = `${offline}.`;
  else if (state === 'unknown') sayWhere = x.last_ms != null ? `Casa has no recent location for ${first}; the last one was at ${clock(x.last_ms, now)}.` : `Casa has no location for ${first} yet.`;
  else {
    const base = eta ? (eta.shared ? `${first} is on the way to ${eta.to}${eta.eta_min != null ? `, about ${eta.eta_min} minutes out` : ''}.` : `${first} is heading home${eta.eta_min != null ? `, about ${eta.eta_min} minutes away` : ''}.`)
      : home ? `${first} is home${since}.`
        : atPlace ? `${first} is at ${x.place_name ?? x.state}${since}.`
          : rest ? (area?.at ? `${first} has been ${area.at} since ${clock(rest, now)}.` : `${first} has been here since ${clock(rest, now)}.`)
            : area?.at ? `${first} is ${area.at}${since}.` : `${first} is out${since}.`;
    const stale = asOf ? ` That was as of ${clock(x.last_ms!, now)}.` : '';
    const bat = battery != null && Number.isFinite(battery) ? ` Battery ${Math.round(battery)} percent.` : '';
    sayWhere = base + stale + bat;
  }

  let sayHome: string;
  if (x.paused || offline || state === 'unknown') sayHome = sayWhere;
  else if (home) sayHome = `${first} is already home.`;
  else if (eta && eta.eta_min != null) sayHome = `${first} should be home in about ${eta.eta_min} minutes${eta.speed_mph != null ? `, going ${eta.speed_mph} miles an hour` : ''}. That is an estimate.`;
  else if (eta) sayHome = `${first} is on the way, but Casa can't estimate when yet.`;
  else if (x.stale) sayHome = `Casa's last reading for ${first} is from ${clock(x.last_ms!, now)}, so it can't say.`;
  else sayHome = `${first} doesn't look like they're heading home yet. ${sayWhere}`;

  return {
    key: x.key, name: x.name, kind: x.kind, is_me: opts.isMe, state,
    place_name: x.paused ? null : x.place_name, since_ms: x.since_ms, last_ms: x.last_ms,
    battery, stale: offline ? true : x.stale && !x.held, heading_home: eta,
    line: `${where}${tail}`, line_private: `${wherePriv}${tail}`,
    say_where: sayWhere, say_home: sayHome,
  };
}

/** Partner first, then trackers, then me. Stable by name within each. */
export function glanceOrder(items: GlanceItem[]): GlanceItem[] {
  const rank = (i: GlanceItem) => (i.is_me ? 2 : i.kind === 'tracker' ? 1 : 0);
  return items.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
