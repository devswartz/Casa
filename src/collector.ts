/**
 * What the phone says about ITSELF — the `device` envelope on an ingest batch.
 *
 * casa's iOS collector posts `{ points: [...], device: {...} }`. Until now the
 * server read the points and threw the envelope away, so when Devon's drive to
 * work on 2026-11-30 came back as a point every few minutes there was no way to
 * tell from the server whether the app had been bursting at all: the only
 * evidence was gap arithmetic over the stored trail, which cannot distinguish
 * "the burst never started" from "the burst ran and its points were refused".
 * A diagnosis inferred from the absence of something is the exact bug class
 * this repo keeps getting bitten by.
 *
 * FOUR RULES, and every one of them is load-bearing:
 *
 *  1. **THE ENVELOPE IS DIAGNOSTIC AND NOTHING ELSE.** It is client-supplied,
 *     so it is in the same category as the body's `person` field: not evidence
 *     of anything the server is allowed to act on. Nothing here is read by any
 *     authorization decision, and nothing here may ever be. `config/policy.yaml`
 *     plus `visible_to` in `config/people.yaml` stay the only places that
 *     decide who may see or write what. In particular `authorization` below is
 *     iOS's *location* authorization — a fact about a permission dialog on a
 *     phone, with no relationship to casa's own authorization model.
 *  2. **A GARBAGE ENVELOPE MUST NOT COST A SINGLE POINT.** The points are the
 *     payload; this is a footnote on them. `parseEnvelope` therefore never
 *     throws, accepts every shape, and answers `null` for anything that is not
 *     an object — and the route calls it AFTER the points are stored.
 *  3. **UNKNOWN KEYS ARE ACCEPTED AND IGNORED.** The iOS build ships on its
 *     own schedule, so a newer app will send keys this server has never heard
 *     of. Ignoring them is the only option that does not break the collector on
 *     every app release. Their NAMES are kept (bounded) because "the app is
 *     sending something this server does not understand" is itself the useful
 *     diagnostic, and an unknown key that is silently discarded is invisible.
 *  4. **NOTHING-EVER-REPORTED IS NOT A FAULT.** A household that has never
 *     posted an envelope is an install that has not started — an older app, or
 *     a member who has not tapped the control. Reporting that as broken is how
 *     an amber light stops meaning anything.
 *
 * In memory, like `RejectedFixes` and `IngestLimiter` beside it: a restart
 * forgetting what a phone said five minutes ago is the right failure direction,
 * and persisting it would mean a table and a migration for a fact that is
 * meaningless an hour later.
 */

/** The only collector that exists. Also the `source` string its points carry. */
export const COLLECTOR_NAME = 'casa:ios';

/**
 * The envelope's contract, as agreed with the iOS side on 2026-11-30.
 *
 * Every field is nullable and every field defaults to null, because "the app
 * did not say" and "the app said false" are different facts and conflating
 * them is how an older build gets accused of being broken. A boolean here is
 * `true`, `false`, or `null` meaning not reported — never falsy-coerced.
 */
export const ENVELOPE_KEYS = [
  // Already on the wire before this file existed.
  'authorization', 'precise', 'battery_state', 'queued',
  // Added 2026-11-30 so a burst can be seen from the server.
  'collector', 'bursting', 'burst_started_ts', 'burst_reason', 'spine',
  'launches', 'last_trigger',
  /*
   * Added later the same day, when Devon asked whether the app knows it is on
   * wifi — a stationary phone on a known network can be judged stationary more
   * cheaply than one that has to keep asking the GPS.
   *
   * THE NETWORK'S NAME IS NOT IN THIS CONTRACT AND MUST NEVER BE ADDED.
   *
   * The phone learns on its own which wifi it sees inside each saved place and
   * keeps a salted hash of it in the Keychain; what it uploads is a boolean.
   * casa does not want the household's network names, this repo is public, and
   * there is no column, field or display here for an SSID, a BSSID or a hash.
   * Nor is one added "in case it arrives later": if a future build ever sends
   * one it must land in `unknown_keys` as a visible surprise rather than be
   * absorbed by a field that was quietly waiting for it. There is a test.
   */
  'network', 'network_known', 'network_at_place',
  /*
   * Added with drive detection (branch drive-detection, 2026-11-30). Every one
   * is diagnostic, like the rest: the burst DECISIONS themselves arrive as
   * `events` beside the points and are persisted (see `parseEvents` below and
   * `collector_events` in src/people.ts); these say what state the machinery
   * was in when the batch was posted.
   *
   *   motion            CoreMotion ACCESS, as the phone names it:
   *                     authorized / denied / restricted / notDetermined /
   *                     unavailable. Not `authorized` means motion was not a
   *                     decision input and the phone ran the pre-motion rule —
   *                     which is exactly the fact that has to be visible.
   *   motion_activity   the activity in effect at the last reading.
   *   departure         whether the dynamic departure geofence is armed.
   *   departure_radius  its radius in metres.
   *   regions           how many geofence conditions are being watched (of 20).
   *   events_queued     decision events still waiting on the phone.
   *   events_dropped    decision events the phone ever had to trim.
   */
  'motion', 'motion_activity', 'departure', 'departure_radius', 'regions',
  'events_queued', 'events_dropped',
  /*
   * Added with the phone-health work (2026-12-04, docs/heartbeat.md). What a
   * phone needs to say about itself so the server can tell "resting" from
   * "cannot report": sent on EVERY batch by builds that also answer the
   * silent check-in probe. `heartbeat` (an integer protocol version) is the
   * marker: absent means an older build, and an older build is never accused
   * of anything for not answering a probe it cannot hear.
   *
   * departure_lat/lon are read (so they are not reported as unknown keys) but
   * never stored: the anchor already arrives on the `departure_armed` event.
   */
  'heartbeat', 'app_version', 'low_power', 'background_refresh', 'battery_level',
  'departure_lat', 'departure_lon', 'departure_armed_ts', 'geofences',
] as const;

export interface DeviceEnvelope {
  /** A constant (`casa:ios`) the app states about itself. Never trusted. */
  collector: string | null;
  /** iOS location authorization: notDetermined/whenInUse/always/denied/… */
  authorization: string | null;
  /** False when iOS granted reduced accuracy — a running collector that cannot
   *  draw a road. */
  precise: boolean | null;
  battery_state: string | null;
  /** Points the app is holding that it has not managed to deliver. */
  queued: number | null;
  /** Whether a dense burst was running when this batch was posted. */
  bursting: boolean | null;
  /** When the current burst began. Normalised to epoch MILLISECONDS, because
   *  everything else in casa is ms and two units in one store is a bug waiting
   *  for a timezone to make it visible. The wire sends seconds. */
  burst_started_ms: number | null;
  burst_reason: string | null;
  /** The always-on fallback watch. False means the app is relying on bursts
   *  alone, which is exactly the state that produced a point every few minutes. */
  spine: boolean | null;
  launches: number | null;
  /** 'burst' | 'slc' | 'place', or whatever a newer build calls it: an
   *  unrecognised value is KEPT as a string rather than flattened to null, so a
   *  new trigger name shows up as itself instead of as a hole. */
  last_trigger: string | null;
  /**
   * WHAT THE PHONE IS CONNECTED OVER: 'wifi', 'cellular', 'other', 'none', or
   * whatever a newer build calls it — an unrecognised value is KEPT as a string
   * for the same reason `last_trigger` is. Null is "the phone did not say".
   *
   * 'none' is an OBSERVATION (the monitor produced a path with no interface on
   * it) and is not the same fact as null.
   */
  network: string | null;
  /**
   * False means `NWPathMonitor` has not produced a path yet — so `network` is
   * UNKNOWN, not 'none'. Conflating those two is the whole reason this key is
   * on the wire, and nothing here is allowed to read a false as "no network".
   */
  network_known: boolean | null;
  /**
   * Whether this network is one the phone learned inside a saved place's
   * geofence. A BOOLEAN, decided on the phone against a salted hash it keeps to
   * itself: see the note on ENVELOPE_KEYS. casa never learns which network.
   */
  network_at_place: boolean | null;
  /** CoreMotion access on the phone. Kept as itself, like `network`. */
  motion: string | null;
  motion_activity: string | null;
  /** Whether a departure geofence is armed. Tri-state. */
  departure: boolean | null;
  departure_radius: number | null;
  regions: number | null;
  events_queued: number | null;
  events_dropped: number | null;
  /** Check-in protocol version. Null: a build that does not answer probes. */
  heartbeat: number | null;
  /** "1.0.2 (81)". Kept as itself. */
  app_version: string | null;
  /** ProcessInfo.isLowPowerModeEnabled. Tri-state. */
  low_power: boolean | null;
  /** UIApplication.backgroundRefreshStatus: available / denied / restricted. */
  background_refresh: string | null;
  /** 0–100, or null when iOS could not say. */
  battery_level: number | null;
  /** When the departure geofence was armed, epoch ms. */
  departure_armed_ms: number | null;
  /** The geofence monitor is up (not stood down). Tri-state. */
  geofences: boolean | null;
  /** Keys this build does not know, by name. Bounded; see rule 3 above. */
  unknown_keys: string[];
}

/** Longest string this will keep out of an envelope. A phone is not allowed to
 *  grow the server's memory with a 2 MB `burst_reason`. */
const MAX_STR = 64;
/** Unknown key names kept per envelope, and the longest name kept. */
const MAX_UNKNOWN = 8;
const MAX_KEY = 40;
/** Above this an epoch is milliseconds; below it, seconds. A 10-digit ms value
 *  would be 1970, so there is nothing to guess wrong about. Same constant as
 *  the ingest route's, for the same reason. */
const SECONDS_CEILING = 1e11;

const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s === '' ? null : s.slice(0, MAX_STR);
};

/** Strictly tri-state. `0`, `''`, `'true'` and `undefined` are all "not said". */
const bool = (v: unknown): boolean | null => (v === true ? true : v === false ? false : null);

/** A non-negative count, or null. A float is rounded; a negative is not a count. */
const count = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
};

/** Epoch seconds (the contract) or milliseconds (tolerated), as ms. */
const stamp = (v: unknown): number | null => {
  const n = count(v);
  if (n === null || n === 0) return null;
  return n < SECONDS_CEILING ? Math.round(n * 1000) : n;
};

/**
 * Read the envelope, or answer null.
 *
 * Null means "there was no envelope" — and that is the NORMAL case, not an
 * error: the Home-Assistant-sourced path posts no envelope at all and must stay
 * exactly as unaffected by this file as it was before it existed. An envelope
 * that is present but unreadable (a string, an array, a number) is also null:
 * there is nothing in it to record, and inventing a row of nulls would put a
 * phone on the diagnostics page that never said anything.
 *
 * This function cannot throw. It is the only thing standing between a malformed
 * body and a batch of points that would otherwise be lost.
 */
export function parseEnvelope(raw: unknown): DeviceEnvelope | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const known = new Set<string>(ENVELOPE_KEYS);
  const unknown: string[] = [];
  for (const k of Object.keys(o)) {
    if (known.has(k)) continue;
    if (unknown.length >= MAX_UNKNOWN) break;
    unknown.push(k.slice(0, MAX_KEY));
  }
  return {
    collector: str(o.collector),
    authorization: str(o.authorization),
    precise: bool(o.precise),
    battery_state: str(o.battery_state),
    queued: count(o.queued),
    bursting: bool(o.bursting),
    burst_started_ms: stamp(o.burst_started_ts),
    burst_reason: str(o.burst_reason),
    spine: bool(o.spine),
    launches: count(o.launches),
    last_trigger: str(o.last_trigger),
    network: str(o.network),
    network_known: bool(o.network_known),
    network_at_place: bool(o.network_at_place),
    motion: str(o.motion),
    motion_activity: str(o.motion_activity),
    departure: bool(o.departure),
    departure_radius: count(o.departure_radius),
    regions: count(o.regions),
    events_queued: count(o.events_queued),
    events_dropped: count(o.events_dropped),
    heartbeat: count(o.heartbeat),
    app_version: str(o.app_version),
    low_power: bool(o.low_power),
    background_refresh: str(o.background_refresh),
    battery_level: (() => { const n = count(o.battery_level); return n !== null && n <= 100 ? n : null; })(),
    departure_armed_ms: stamp(o.departure_armed_ts),
    geofences: bool(o.geofences),
    unknown_keys: unknown,
  };
}

/* ------------------------------------------------------- decision events ---
 *
 * WHY A BURST DID OR DID NOT START, AND WHY IT ENDED — PERSISTED.
 *
 * Added 2026-11-30 after a day on which bursts failed to start on three of
 * five drives and nothing on the server could say why: the envelope above is
 * a snapshot of the machinery at the moment a batch is posted, and it lives in
 * memory. These are the decisions themselves, one row each, kept in
 * `collector_events` (src/people.ts) so the next drive's analysis is a query.
 *
 * Same rules as the envelope, and for the same reasons:
 *  - DIAGNOSTIC ONLY. Nothing reads these to authorize, accept or derive
 *    anything. They are the phone's account of itself.
 *  - A GARBAGE EVENT COSTS NOTHING BUT ITSELF. `parseEvents` cannot throw, and
 *    the route calls it after every point has been offered to the store.
 *  - UNKNOWN KEYS ARE KEPT BY NAME, per row, so a field a newer build invents
 *    shows up as itself instead of vanishing.
 *  - THERE IS NO FIELD FOR A NETWORK NAME, A BSSID OR A HASH. One that arrives
 *    lands in `unknown_keys` as a visible surprise, exactly like the envelope.
 */

/** The event fields this server reads. Anything else is an unknown key. */
export const EVENT_KEYS = [
  'id', 'ts', 'kind', 'reason', 'burst', 'speed', 'accuracy', 'lat', 'lon',
  'radius', 'place', 'motion', 'motion_access', 'age',
  /* `checkin` events (docs/heartbeat.md): the probe's id, echoed back. */
  'ref',
] as const;

/** At most this many events are read from one batch; the rest are counted. */
export const MAX_EVENTS = 200;
/** A reason can carry an error string from iOS; a little longer than MAX_STR. */
const MAX_REASON = 120;

export interface CollectorEventIn {
  /** The phone's own id for the event, so a re-sent batch writes nothing twice. */
  id: string;
  /** Phone clock, epoch MILLISECONDS. */
  ts_ms: number;
  /** burst_start | burst_refused | burst_end | burst_error | burst_diag |
   *  burst_paused | burst_resumed | edge | departure_armed |
   *  departure_unarmed | location_error — or whatever a newer build sends,
   *  kept as itself. */
  kind: string;
  reason: string | null;
  /** The burst's id: its start in epoch SECONDS, as the points carry it. */
  burst: number | null;
  speed: number | null;
  accuracy: number | null;
  lat: number | null;
  lon: number | null;
  radius: number | null;
  place: string | null;
  motion: string | null;
  motion_access: string | null;
  age_sec: number | null;
  /** A `checkin`'s echo of the probe it answers. */
  ref: string | null;
  unknown_keys: string[];
}

export interface ParsedEvents {
  events: CollectorEventIn[];
  /** Read but unusable — not an object, no id/kind/ts, a timestamp out of range. */
  refused: number;
  /** Past MAX_EVENTS. Counted, not read. */
  truncated: number;
}

/** A finite number within bounds, or null. */
const num = (v: unknown, lo = -Infinity, hi = Infinity): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
};

/** A burst id is epoch SECONDS on the wire; milliseconds are tolerated. */
export const burstIdOf = (v: unknown): number | null => {
  const n = count(v);
  if (n === null || n === 0) return null;
  return n < SECONDS_CEILING ? n : Math.round(n / 1000);
};

/**
 * Read the `events` array of an ingest body. Never throws. `nowMs` and the two
 * bounds are the route's, so an event is held to the same clock as a point.
 */
export function parseEvents(raw: unknown, nowMs: number, futureMs: number, pastMs: number): ParsedEvents {
  const out: ParsedEvents = { events: [], refused: 0, truncated: 0 };
  if (!Array.isArray(raw)) return out;
  out.truncated = Math.max(0, raw.length - MAX_EVENTS);
  const known = new Set<string>(EVENT_KEYS);
  for (const e of raw.slice(0, MAX_EVENTS)) {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) { out.refused++; continue; }
    const o = e as Record<string, unknown>;
    const id = str(o.id);
    const kind = str(o.kind);
    const ts = stamp(o.ts);
    if (!id || !kind || ts === null || ts > nowMs + futureMs || ts < nowMs - pastMs) {
      out.refused++;
      continue;
    }
    const unknown: string[] = [];
    for (const k of Object.keys(o)) {
      if (known.has(k)) continue;
      if (unknown.length >= MAX_UNKNOWN) break;
      unknown.push(k.slice(0, MAX_KEY));
    }
    const reason = typeof o.reason === 'string' && o.reason.trim() !== ''
      ? o.reason.trim().slice(0, MAX_REASON) : null;
    out.events.push({
      id,
      ts_ms: ts,
      kind,
      reason,
      burst: burstIdOf(o.burst),
      speed: num(o.speed, 0, 200),
      accuracy: num(o.accuracy, 0, 100_000),
      lat: num(o.lat, -90, 90),
      lon: num(o.lon, -180, 180),
      radius: num(o.radius, 0, 100_000),
      place: str(o.place),
      motion: str(o.motion),
      motion_access: str(o.motion_access),
      age_sec: count(o.age),
      ref: str(o.ref),
      unknown_keys: unknown,
    });
  }
  return out;
}

/** One phone's last word, with the time the SERVER received it. */
export interface EnvelopeRow {
  person: string;
  /**
   * Which phone. The device credential's subject (`device:<id>`) for the
   * collector, the session's device name for a signed-in browser, null when
   * neither is known. A person can hold more than one credential, and "my old
   * phone is still posting" is a thing that has to be visible.
   */
  device: string | null;
  /** Server receipt time. NOT a timestamp from the phone: the one clock in this
   *  whole picture that is not a client's. */
  at_ms: number;
  envelope: DeviceEnvelope;
}

/**
 * The latest envelope per person per phone.
 *
 * Capped, and the cap is the point: `device` is derived from a credential id,
 * and a client in a loop minting credentials must not be able to grow this
 * without bound. The oldest row goes first, which is the right one to lose.
 */
export class DeviceEnvelopes {
  private readonly rows = new Map<string, EnvelopeRow>();

  constructor(private readonly cap = 32) {}

  /** Record one envelope. A null envelope is a no-op, so a caller never has to
   *  branch — `note(k, d, parseEnvelope(body.device))` is the whole call. */
  note(person: string, device: string | null, envelope: DeviceEnvelope | null,
    nowMs = Date.now()): void {
    if (!envelope || typeof person !== 'string' || person === '') return;
    const key = `${person}|${device ?? ''}`;
    this.rows.set(key, { person, device, at_ms: nowMs, envelope });
    if (this.rows.size > this.cap) {
      const oldest = [...this.rows.entries()].sort((a, b) => a[1].at_ms - b[1].at_ms);
      for (const [k] of oldest.slice(0, this.rows.size - this.cap)) this.rows.delete(k);
    }
  }

  /** Every phone this person has posted from, newest first. */
  forPerson(person: string): EnvelopeRow[] {
    return [...this.rows.values()]
      .filter((r) => r.person === person)
      .sort((a, b) => b.at_ms - a.at_ms);
  }

  /** Everything, newest first. */
  all(): EnvelopeRow[] {
    return [...this.rows.values()].sort((a, b) => b.at_ms - a.at_ms);
  }
}

/* ------------------------------------------------------------- the report ---
 *
 * Shaped here rather than in src/lab.ts so that the words and the state are
 * decided in one place and the panel and its detail page cannot disagree.
 */

export type Severity = 'ok' | 'warn' | 'bad' | 'idle';

export type CollectorState =
  /** Nothing has ever been posted. An install that has not started — rule 4. */
  | 'never'
  /** The phone says iOS will not let it collect in the background. */
  | 'blocked'
  /** It reported once, and not lately. */
  | 'quiet'
  /** Collecting, but without precise location or without the fallback watch. */
  | 'degraded'
  /** A dense burst was running at the last report. */
  | 'bursting'
  /** Reporting, resting. The normal case. */
  | 'idle';

const SEVERITY: Record<CollectorState, Severity> = {
  never: 'idle', blocked: 'bad', quiet: 'warn', degraded: 'warn',
  bursting: 'ok', idle: 'ok',
};

/** The authorizations that let the app collect while it is not on screen.
 *  Anything else — `denied`, `restricted`, `whenInUse`, `notDetermined` — is a
 *  collector that cannot do its job, and it is the phone's own word for it. */
const BACKGROUND_OK: ReadonlySet<string> = new Set(['always', 'authorizedAlways']);

/**
 * One person's last day of cadence, as the store recorded it.
 *
 * Re-declared here rather than imported from src/people.ts so this file stays
 * free of the store: everything in it is shaped from plain data a caller hands
 * in, which is what lets the whole report be tested without a database. The
 * shapes are asserted to match in the self-tests.
 */
export interface TriggerShare {
  since_ms: number;
  total: number;
  untagged: number;
  triggers: Array<{ trigger: string; count: number }>;
}

/** The word for points that carried no trigger. One spelling, used by the
 *  bars, the rows and the pairing below, so the three cannot disagree. */
export const NO_TRIGGER = 'no trigger';

/**
 * THE NETWORK THE PHONE LAST REPORTED, BESIDE THE DAY IT ACTUALLY HAD.
 *
 * This exists to make one specific regression legible without SQL. Cars have
 * wifi hotspots. The iOS side uses "on wifi" only as a tiebreaker on a phone it
 * has already judged stationary — but if that constraint ever slipped, a phone
 * joining a car's hotspot would be read as parked and the collector would fall
 * back to the spine's ~300 s floor. That is exactly the "a point every five
 * minutes" bug Devon reported on the morning of 2026-11-30, except with the
 * cause moved somewhere harder to look. Its signature is a commute that comes
 * back as a wall of `slc` rows WHILE the envelope said `wifi`, so the two halves
 * are put next to each other here.
 *
 * TWO MEASUREMENTS, NOT A JOIN — and this is the honest part. `word` comes from
 * the in-memory envelope ledger and is the LAST BATCH's word, seconds or hours
 * old. `mix` comes from `location_points` over the last day. casa does not
 * store a network per point (deliberately: see the report), so it cannot claim
 * the network above was the network during those points. Every surface that
 * draws `paired` says so in the line underneath it; nothing may present it as
 * one fact.
 *
 * NOTHING HERE IS A COLOUR. A phone sitting at home on house wifi all day also
 * reads as "wifi, mostly slc", because a stationary phone's fixes are
 * throttled; an amber on that pattern would be amber every day, which is how a
 * lamp stops meaning anything. The combination is shown and the reader judges.
 */
export interface NetworkRead {
  /** Exactly what the phone said, kept as itself. Null: it did not say. */
  value: string | null;
  /** `network_known`, tri-state. False means "not worked out yet". */
  known: boolean | null;
  /** `network_at_place`, tri-state. A boolean about a hash casa never sees. */
  at_place: boolean | null;
  /** One phrase for a human, or null when the phone said nothing at all. */
  word: string | null;
  /** Why that phrase, when it needs saying. Goes under the word, never in it. */
  why: string | null;
  /** True ONLY when the phone named wifi. A `network_known: false` is not this,
   *  and neither is an unrecognised string. */
  wifi: boolean;
  /** The day's largest share, from the DATABASE. Null when there are no points. */
  mix: { trigger: string; pct: number } | null;
  /** The two, side by side: "wifi · 83% slc". Null when there is neither. */
  paired: string | null;
}

/** Shaped here rather than in src/lab.ts, like the rest of this report: the
 *  words are decided once so the card and its page cannot disagree. */
export function networkRead(
  e: DeviceEnvelope | null, trail: TriggerShare | null,
): NetworkRead {
  const value = e?.network ?? null;
  const known = e?.network_known ?? null;
  const at_place = e?.network_at_place ?? null;

  /* An observed value is printed verbatim — 'wifi', 'none', or a word a newer
     build invented. Only the ABSENCE of one needs a phrase, and there are two
     different absences. */
  const word = value !== null
    ? value
    : known === false
      ? 'not worked out yet'
      : known === true
        ? 'not named'
        : null;

  const why = [
    value === 'none' ? 'the phone says it had no network at all' : null,
    value === null && known === false
      ? 'the monitor has not produced a path yet — which is not "no network"'
      : null,
    value === null && known === true
      ? 'the app says it knows, but named no interface'
      : null,
    at_place === true ? 'a network it has seen at a saved place' : null,
    at_place === false ? 'not one it has seen at a saved place' : null,
  ].filter((x): x is string => x !== null).join(' · ') || null;

  /* Untagged counts as a share of its own: a day that is mostly "no trigger" is
     an older app, and reading that as "no bursts" would be a conclusion drawn
     from an absence. */
  const shares = trail === null || trail.total === 0 ? [] : [
    ...trail.triggers.map((t) => ({ trigger: t.trigger, count: t.count })),
    ...(trail.untagged > 0 ? [{ trigger: NO_TRIGGER, count: trail.untagged }] : []),
  ].sort((a, b) => b.count - a.count || a.trigger.localeCompare(b.trigger));
  const top = shares[0];
  const mix = top && trail
    ? { trigger: top.trigger, pct: (top.count / trail.total) * 100 }
    : null;

  const paired = word === null && mix === null ? null : [
    word ?? 'network not reported',
    mix === null ? 'no points today' : `${Math.round(mix.pct)}% ${mix.trigger}`,
  ].join(' · ');

  return { value, known, at_place, word, why, wifi: value === 'wifi', mix, paired };
}

export interface CollectorPerson {
  key: string;
  name: string;
  /** True when `config/people.yaml` says this member's own phone is the source.
   *  A person who is NOT expected but has reported anyway is still listed — a
   *  phone posting after the roster moved back to Home Assistant is a fact. */
  expected: boolean;
  state: CollectorState;
  severity: Severity;
  /** How long ago the newest envelope arrived, by the server's clock. */
  age_ms: number | null;
  latest: EnvelopeRow | null;
  /** Every phone, newest first. More than one means more than one credential. */
  devices: EnvelopeRow[];
  /**
   * WHAT WOKE THE PHONE over the last day, counted.
   *
   * The envelope says what the app was doing at the moment it posted; this says
   * what it has actually been doing. They answer different halves of the same
   * question, and the second is the one that distinguishes a burst whose live
   * updates were duty-cycled ("mostly burst, still sparse") from no burst at
   * all ("all slc"). Null when the store had nothing for this person.
   */
  trail: TriggerShare | null;
  /**
   * What it last said it was connected over, beside what the day looked like.
   * Diagnostic, uncoloured, and NOT a join — see `NetworkRead` above.
   */
  network: NetworkRead;
  /**
   * Plain facts worth saying out loud, already in words. Not a mechanism and
   * not a metric name — these are read by a maintainer on the Lab tab, which is
   * admin-only, but there is no reason for them to be jargon even there.
   */
  notes: string[];
}

export interface CollectorReport {
  /** Members whose roster entry says casa's own app is the source. */
  expected: number;
  /**
   * The last day's cadence across everybody on this page, highest first, plus
   * how many points carried no trigger. For the card, which has room for a
   * mix but not for a table.
   */
  trail: TriggerShare | null;
  /** Of those, how many have ever posted an envelope. */
  reporting: number;
  /** How many were bursting at their last report. */
  bursting: number;
  /**
   * How many NAMED wifi at their last report. The other half of the pairing,
   * at household scale.
   */
  on_wifi: number;
  /**
   * How many said anything at all about their network. ZERO IS NOT "NOBODY IS
   * ON WIFI" — it is an app too old to have been asked, so the surfaces omit
   * the figure entirely rather than drawing a 0 that reads as a measurement.
   */
  network_reported: number;
  /** The worst state on the page, for the card's colour. */
  worst: Severity;
  people: CollectorPerson[];
}

export interface RosterEntry {
  key: string;
  name: string;
  /** Whether this member's roster entry selects casa's own collector. */
  casa: boolean;
}

/**
 * Turn the roster and the ledger into the page.
 *
 * `quietMs` is how long a phone that is supposed to be collecting may say
 * nothing before that is worth a colour. It is NOT the Map's own freshness fuse
 * and must not be confused with it: the Map asks "is this position current",
 * this asks "is the app still talking to us at all", and a phone can be posting
 * envelopes for a parked car whose points are all throttled. Defaulted by the
 * caller from `env.locationStaleSec` so there is one knob, not two.
 */
export function collectorReport(args: {
  roster: readonly RosterEntry[];
  rows: readonly EnvelopeRow[];
  quietMs: number;
  nowMs?: number;
  /** person key -> the last day's trigger counts, from `People.triggers()`.
   *  Optional: absent is "the store was not asked", which is not a fault. */
  triggers?: Readonly<Record<string, TriggerShare>>;
}): CollectorReport {
  const now = args.nowMs ?? Date.now();
  const byPerson = new Map<string, EnvelopeRow[]>();
  for (const r of args.rows) {
    const list = byPerson.get(r.person) ?? [];
    list.push(r);
    byPerson.set(r.person, list);
  }
  for (const list of byPerson.values()) list.sort((a, b) => b.at_ms - a.at_ms);

  /* Everyone the roster expects, plus anyone who has reported without being
     expected. The second half is deliberate: a phone still posting after its
     member was switched back to Home Assistant is the kind of thing that has
     to be visible rather than filtered out for tidiness. */
  const keys = [
    ...args.roster.filter((p) => p.casa).map((p) => p.key),
    ...[...byPerson.keys()].filter((k) => !args.roster.some((p) => p.casa && p.key === k)),
  ];

  const people: CollectorPerson[] = keys.map((key) => {
    const cfg = args.roster.find((p) => p.key === key);
    const trail = args.triggers?.[key] ?? null;
    const devices = byPerson.get(key) ?? [];
    const latest = devices[0] ?? null;
    const age = latest ? Math.max(0, now - latest.at_ms) : null;
    const e = latest?.envelope ?? null;
    const notes: string[] = [];

    if (e) {
      if (e.precise === false) notes.push('Precise location is off');
      if (e.spine === false) notes.push('The background fallback is not running');
      if (e.queued !== null && e.queued > 0) {
        notes.push(`${e.queued} point${e.queued === 1 ? '' : 's'} waiting to send`);
      }
      if (e.collector !== null && e.collector !== COLLECTOR_NAME) {
        notes.push(`Reported by ${e.collector}, not ${COLLECTOR_NAME}`);
      }
      /* Motion is the one drive-detection input the phone can be without, and
         without it the phone quietly runs the older rule. Said in words; no
         colour, because a household that declined the prompt is not broken. */
      if (e.motion === 'denied' || e.motion === 'restricted') {
        notes.push('Motion is off, so drives are detected from speed alone');
      } else if (e.motion === 'unavailable') {
        notes.push('This phone cannot report motion');
      } else if (e.motion === 'notDetermined') {
        notes.push('Motion has not been allowed yet');
      }
      if (e.events_dropped !== null && e.events_dropped > 0) {
        notes.push(`${e.events_dropped} burst decision${e.events_dropped === 1 ? ' was' : 's were'} lost on the phone`);
      }
      if (e.unknown_keys.length > 0) {
        notes.push(`The app is sending ${e.unknown_keys.length} field${
          e.unknown_keys.length === 1 ? '' : 's'} this version does not read`);
      }
    }
    if (devices.length > 1) notes.push(`${devices.length} phones are posting`);
    if (cfg && !cfg.casa) notes.push('The roster does not expect this phone to be collecting');

    /* Precedence, worst cause first. `blocked` outranks `quiet` because a
       blocked phone is ALSO about to go quiet, and the permission is the thing
       to act on. `never` outranks everything and is not a fault at all. */
    const state: CollectorState = latest === null || e === null
      ? 'never'
      : e.authorization !== null && !BACKGROUND_OK.has(e.authorization)
        ? 'blocked'
        : age !== null && age > args.quietMs
          ? 'quiet'
          : e.precise === false || e.spine === false
            ? 'degraded'
            : e.bursting === true
              ? 'bursting'
              : 'idle';

    return {
      key,
      name: cfg?.name ?? key,
      expected: cfg?.casa === true,
      state,
      severity: SEVERITY[state],
      age_ms: age,
      latest,
      devices,
      trail,
      network: networkRead(e, trail),
      notes,
    };
  });

  const rank: Record<Severity, number> = { ok: 0, idle: 0, warn: 1, bad: 2 };
  const reporting = people.filter((p) => p.latest !== null).length;
  /*
   * NOTHING EVER REPORTED IS GREY, NOT GREEN AND NOT AMBER — rule 4 at the top
   * of this file, and the reason this is not just the reduce below. An install
   * that has not started must not claim to be healthy either: a green card
   * saying "collecting" over a phone that has never said a word is the same
   * absence-read-as-a-pass this whole file exists to stop.
   */
  const worst: Severity = reporting === 0
    ? 'idle'
    : people.reduce<Severity>((w, p) => (rank[p.severity] > rank[w] ? p.severity : w), 'ok');
  /*
   * The household's mix, summed over the people on THIS page only — not over
   * the whole table. A tracker on the Home-Assistant path contributes hundreds
   * of untagged rows a day, and folding those in would drown the one signal
   * this is for.
   */
  const counts = new Map<string, number>();
  let total = 0;
  let untagged = 0;
  let since = now;
  for (const x of people) {
    if (!x.trail) continue;
    total += x.trail.total;
    untagged += x.trail.untagged;
    since = Math.min(since, x.trail.since_ms);
    for (const t of x.trail.triggers) {
      counts.set(t.trigger, (counts.get(t.trigger) ?? 0) + t.count);
    }
  }
  const trail: TriggerShare | null = total === 0 ? null : {
    since_ms: since,
    total,
    untagged,
    triggers: [...counts.entries()]
      .map(([trigger, count]) => ({ trigger, count }))
      .sort((a, b) => b.count - a.count || a.trigger.localeCompare(b.trigger)),
  };

  return {
    expected: args.roster.filter((p) => p.casa).length,
    reporting,
    bursting: people.filter((p) => p.state === 'bursting').length,
    on_wifi: people.filter((p) => p.network.wifi).length,
    network_reported: people.filter(
      (p) => p.network.value !== null || p.network.known !== null,
    ).length,
    worst,
    trail,
    people,
  };
}


/**
 * The shell's collector status (ios CollectorController.status()) reduced to
 * the scalars worth keeping in the audit line. Anything else is dropped; a
 * non-object is null. No coordinates exist in that status, and none can get
 * through this.
 */
export function collectorSummary(raw: unknown): Record<string, string | number | boolean> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const out: Record<string, string | number | boolean> = {};
  const keep: Record<string, 'string' | 'number' | 'boolean'> = {
    authorization: 'string', precise: 'boolean', monitoring: 'boolean', bursting: 'boolean',
    geofences: 'boolean', queued: 'number', events_queued: 'number', last_upload_ts: 'number',
    last_error: 'string', motion: 'string', burst_stalls: 'number', app_version: 'string',
  };
  for (const [k, t] of Object.entries(keep)) {
    const v = o[k];
    if (typeof v !== t) continue;
    if (t === 'number' && !Number.isFinite(v as number)) continue;
    out[k] = t === 'string' ? String(v).slice(0, 120) : (v as number | boolean);
  }
  return Object.keys(out).length ? out : null;
}
