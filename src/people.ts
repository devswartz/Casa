/*
 * People — where the household is, and where it has been.
 *
 * The collection already existed; the storage did not. HA's recorder holds a
 * real GPS trail and purges it after 10 days, and `purge_keep_days` is global,
 * so "keep location longer" would have meant keeping *everything* longer
 * (565 MB per 10 days). Prometheus has two years of `hass_person_state` but
 * that series is 1/0 — no coordinates — and the Grafana in front of it has
 * anonymous viewing on. So the history lives here instead, in the SQLite
 * database every other module already uses.
 *
 * Three things shape this file:
 *
 *  1. **One write path.** `ingest()` is it. The HA subscriber turns a tracker
 *     state change into an `ingest()` call with source `ha:<entity_id>`; the
 *     backfill feeds the recorder's history through the same call; casa's
 *     future iOS collector will POST into it with source `casa:ios`. Two code
 *     paths would mean two throttles and two visit machines that disagree,
 *     and the whole point of the design is that nothing downstream notices
 *     when the source swaps.
 *  2. **Presence must not fork.** Six HA automations key off `person.*` and
 *     its trackers — garage door on arrival, unlock on
 *     arrival, relock, lock when empty, lights off when empty, wax melt.
 *     HA stays authoritative for every one of them. This module READS
 *     trackers. The push back into HA exists but is default OFF; see
 *     `pushToHa()`.
 *  3. **No third-party geocoder.** Household coordinates never leave the
 *     house. Inside a place we show the place's name; outside one we show
 *     the area ("Near Oshkosh, WI") from a built-in town list and the
 *     distance from home, both computed here (src/area-names.ts).
 */
import Database from 'better-sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { env } from './config.js';
import { fmtDistance } from './units.js';
import type { HaClient, HaState } from './ha.js';
import { areaOf, namedArea, type AreaName } from './area-names.js';

export interface PersonConfig {
  key: string;
  name: string;
  /**
   * The automation-side `person.*` entity, when there is one.
   *
   * Documentation only — nothing in this module reads it, and that is on
   * purpose: presence belongs to HA and casa resolves position from
   * `trackers`. Optional because not everyone on the map is a person. The
   * dog's collar has no `person` entity and never will — the six presence
   * automations key off phones — and writing `person.miley` here to satisfy
   * the type would put a lie in the one file that exists to be read.
   */
  ha_person?: string | null;
  trackers: string[];
  battery?: string | null;
  /**
   * An explicit charging entity, for a tracker that reports it as its own
   * `binary_sensor` instead of as the companion app's `_battery_state`
   * string. See `batteryState()`.
   */
  charging?: string | null;
  /**
   * An optional collar status sensor (Tractive `sensor.<id>_status`). With
   * `battery` and `charging` it is one of the entities whose own report time
   * says when the DEVICE last spoke (see `reportMs()`).
   */
  status?: string | null;
  /**
   * An optional collar `binary_sensor` that is `on` while the collar sits in
   * Tractive's power-saving zone (Home). Reporting is then rare by design, so
   * "at Home and saving power" is not a fault (see `savingPower()`). It is
   * NOT one of the report-time sensors: it never makes a collar look fresh.
   */
  power_saving?: string | null;
  geocode?: string | null;
  /**
   * The notify service that asks THIS member's phone to report its position,
   * or null/absent when there is nothing to ask.
   *
   * It is config rather than inference for two reasons. The browser must
   * never name an HA service — it only ever sees the boolean `locate` on
   * PersonLive — and the resolved string is prefix-checked against
   * `LOCATE_SERVICE_PREFIX` before any call, so this field is an allowlist
   * built by hand and not a parameter.
   *
   * Absent for the dog's collar: there is no phone behind it, nothing can be
   * asked, and the UI offers no button and no sentence about the missing one.
   */
  locate?: string | null;
  /**
   * Where this member's position comes from: `ha` (default) or `casa`.
   *
   * THE SWITCH THAT SHIPS THE COLLECTOR DARK. `POST /api/v1/devices` refuses
   * to mint a collector credential unless this says `casa`, so a build on a
   * phone whose member has not been switched on cannot enrol, never asks for
   * background location and never starts a location API. Day one is Devon
   * only; Vida and Miley keep Home-Assistant-sourced positions and get no
   * second enrolment path.
   *
   * Validated in `loadPeople()` rather than merely read: unknown fields are
   * ignored by the loader, so `collector: cassa` would pass the image build,
   * the member would silently never switch, and the symptom would be "the app
   * isn't reporting" — an absence read as a pass.
   */
  collector?: 'ha' | 'casa' | null;
  visible_to: string[];
}

/** The two values `collector` may take. Absent means `ha`. */
export const COLLECTORS = ['ha', 'casa'] as const;
export type Collector = (typeof COLLECTORS)[number];

/** True when this member's own phone is allowed to be the collector. */
export const collectsForCasa = (c: PersonConfig | undefined): boolean =>
  c?.collector === 'casa';

export interface Place {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radius_m: number;
  icon: string | null;
  ha_zone: string | null;
}

export interface Visit {
  id: number;
  person: string;
  place_id: string | null;
  place_name: string;
  arrived_ms: number;
  left_ms: number | null;
  /** Clipped to the queried window, so "yesterday" cannot report 1500 minutes. */
  minutes: number;
  lat: number | null;
  lon: number | null;
  /**
   * True when this row is an interval the phone said NOTHING about, rather
   * than an observed stay. Never labelled "Away": not reporting is not the
   * same as being out, and the UI has to be able to tell them apart.
   */
  gap: boolean;
  /**
   * On a gap row, where the person was last SEEN before the silence — so the
   * UI can say "No data since 6:04 PM · last seen at Home" instead of
   * throwing away the one fact the interval contains. Null on an ordinary
   * stay, and null on a gap that began somewhere unnamed.
   *
   * It is deliberately NOT `place_id`: that stays NULL on a gap row so a
   * consumer which only knows about stays cannot mistake a hole for one.
   */
  last_place_id: string | null;
  last_place_name: string | null;
  /**
   * On a gap row that is a STATIONARY SILENCE rather than an unknown one: the
   * name of where the person was for it — a saved place ("Home") or, for an
   * unsaved spot, the town from the offline gazetteer ("Bend, OR"). Null on
   * every other row and on a gap that is genuinely unknown. The rule is
   * `heldGapName()` and docs/map-day-stationary.md. `gap` stays true either
   * way, so every figure that excludes holes still excludes them.
   */
  held_name: string | null;
  /** The saved place behind `held_name`, when it is one. */
  held_place_id: string | null;
  /**
   * Where a held gap's silence was spent: the last fix before it (the same
   * point the name above was derived from), so tapping the row can show the
   * place on the map. Null on every other row. Nothing the day's own track
   * does not already carry.
   */
  held_lat: number | null;
  held_lon: number | null;
  /**
   * An unnamed, non-gap row's area from its own lat/lon ("Near Oshkosh,
   * WI"), named on this server from the built-in town list
   * (src/area-names.ts). Null on a saved place, a gap, or a row with no
   * coordinates. `place_name` keeps saying "Away" so nothing that matches on
   * it changes; the page prefers this for a stay.
   */
  area_name: string | null;
  /**
   * What this row IS, derived on read from the row plus the day's own track.
   * Nothing is stored and there is no migration — see docs/design/map/
   * proposal.md §6a for the long argument and plan.md §4e for the short one.
   *
   *   'gap'      the store's hole: no fixes at all for longer than the
   *              two-hour fuse. It carries lat/lon NULL on purpose, so a row
   *              with no coordinates can never be promoted. Structural, not a
   *              threshold — a SILENCE IS NEVER A JOURNEY, and the inverse of
   *              that rule once collapsed ten days of real history into one
   *              238-hour row.
   *   'stay'     a named place; or somewhere unnamed they did not leave.
   *   'journey'  an away row with at least two fixes in it whose first and
   *              last are more than one place radius apart. Travel has to be
   *              evidenced by fixes that MOVED; an interval alone never
   *              promotes anything. `timeline()` then cuts a journey at
   *              every stop inside it (`splitJourney`), so a drive that
   *              parks somewhere unsaved ends where it parked.
   */
  kind: 'stay' | 'journey' | 'gap';
}

export interface TrackPoint {
  ts: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  /** The phone's own reading in m/s (CoreLocation), or null: absent on the HA path, negative = invalid. */
  speed?: number | null;
}

export interface PersonLive {
  key: string;
  name: string;
  state: string;
  place_id: string | null;
  place_name: string | null;
  since_ms: number | null;
  lat: number | null;
  lon: number | null;
  accuracy: number | null;
  distance_m: number | null;
  bearing: string | null;
  battery: number | null;
  /** When `battery` was read (HA sensor report time, else the fix it rode on); null when no battery. */
  battery_at: number | null;
  battery_state: string | null;
  geocode: string | null;
  /**
   * Outside every saved place, the area the newest fix is in ("Near
   * Oshkosh, WI"), named on this server from the built-in town list
   * (src/area-names.ts); no coordinate is sent anywhere to get it. Null at a
   * saved place, with no fix, during a silence (`gap`), and ALWAYS while
   * sharing is paused: a paused person's area is never given out.
   */
  area: AreaName | null;
  last_ms: number | null;
  /**
   * COLLARS ONLY (a tracker with a battery/charging/status sensor): when the
   * device itself last reported, judged by those sensors' own HA report time,
   * never by the tracker entity (the Tractive integration rewrites that one on
   * a timer, unchanged, which looked like a fresh fix for two days in Dec
   * 2026). `last_ms` is already capped to it. Null for phones and for a
   * collar with no sensor to judge by.
   */
  report_ms: number | null;
  /** The collar has not reported for COLLAR_SILENT_MS: say so, never "Home". */
  silent: boolean;
  /**
   * COLLARS ONLY: the collar is in Tractive's power-saving zone AND Home
   * Assistant says its tracker is `home`. It reports rarely on purpose, so the
   * 2 h "hasn't reported" rule is waived; the 12 h `silent` rule is NOT.
   */
  power_saving: boolean;
  /**
   * How fast this person is moving right now, in m/s, or null.
   *
   * Null is the answer whenever the data cannot support a number: the newest
   * fix is old, the phone reported no usable speed and two fixes cannot be
   * trusted to derive one, or the figure is not physically plausible. It is
   * NEVER 0 as a stand-in for "unknown". `speed_src` says where it came from.
   */
  speed_mps: number | null;
  speed_src: 'reported' | 'derived' | null;
  stale: boolean;
  /**
   * Silent inside a saved place with no reported exit: `stale` then runs on
   * HELD_MAX_MS (12 h) instead of the 45-minute fuse. The map draws a held
   * person as fresh. See HELD_MAX_MS.
   */
  held: boolean;
  /** Why `held`: a saved place, an armed departure geofence at an unsaved stop, or null. */
  held_by: 'place' | 'departure' | null;
  /**
   * Departure-held only: when the current rest at the unsaved stop began (the
   * first fix of the unbroken run inside the armed circle), so the card can
   * say "resting here since 2:01 PM" instead of "out since" the departure
   * from the last place. Null otherwise.
   */
  rest_since_ms: number | null;
  /**
   * Held only: the newest moment the phone itself vouched the person is still
   * at the held place, epoch ms — a fix, or a CONFIRMATION (a contact while
   * held from a phone reporting Always, precise and geofences up; see
   * src/phone-health.ts KEEP_UP_MS, which asks for one every 20 min). Never
   * older than the last fix; null when not held or nothing newer is known.
   * The map shows it as "Still there at 9:40 AM".
   */
  confirmed_ms: number | null;
  /**
   * True when the open row is really a SILENCE rather than a whereabouts: the
   * phone has not reported for longer than VISIT_GAP_MS and the last fix
   * resolved to no named place. `state` is then 'unknown' and `since_ms` is
   * when the silence began, so the UI says "no data since 10:04 PM" instead of
   * asserting where someone is.
   *
   * Distinct from `stale`, which is a much shorter fuse (45 minutes) and only
   * means "this reading is not fresh". A stale fix at a named place is still a
   * position; a gap is the absence of one.
   */
  gap: boolean;
  source: string | null;
  /**
   * A person, or a thing with a tracker on it.
   *
   * Derived from the absence of `ha_person`, which is the one field that is
   * already documented as "the dog's collar has no person entity and never
   * will". The browser draws a tracker as a different SHAPE, and it must not
   * sniff this from the name, the battery entity's suffix or the source
   * string — all three are guesses that break the day somebody adds a second
   * tracker.
   */
  kind: 'person' | 'tracker';
  /**
   * Whether this member has a phone that can be asked to report.
   *
   * A boolean, never the service name: nothing in the browser ever learns
   * what HA calls anybody's phone.
   */
  locate: boolean;
  /**
   * Sharing paused by the person themself (or an admin), or null.
   *
   * While this is set casa refuses every new fix for this person at
   * `ingest()` — not merely hides it — so nothing downstream (the trail,
   * place alerts, drive summaries, Home Assistant) ever sees one. The
   * position on this row is the last one from BEFORE the pause, and the map
   * says so. `until_ms` null means "until I resume".
   */
  paused: PauseInfo | null;
  /**
   * LIVE TRACKING (docs/live-tracking.md): the person's own recent fixes,
   * oldest first, so the Map can PLAY the path back smoothly instead of
   * jumping the pin from one upload to the next. A phone drains its burst
   * queue about every 30 s, so one upload carries two or three fixes and the
   * newest alone would throw the rest of the road away.
   *
   * Relays are removed (see liveFixes). Empty, never stale data, whenever the
   * position is not live: paused, stale, a silence, or no fix in the window.
   * Same visibility as lat/lon on this row: nothing here is not already on
   * the person's timeline.
   */
  live_fixes: LiveFix[];
  /**
   * Direction of travel in degrees (0 = north, clockwise), or null: the
   * newest live fix's own course when the phone reported a valid one while
   * moving, else the bearing of the last real displacement between live
   * fixes. Null when not moving.
   */
  heading_deg: number | null;
}

/** An active pause. */
export interface PauseInfo {
  since_ms: number;
  /** When it ends by itself, or null for "until I resume". */
  until_ms: number | null;
  /** Who paused it (a casa user name). */
  by: string;
}

/** What `presence()` answers: the newest stored fix plus where the visit machine has them. */
export interface Presence {
  fix_ts: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  speed: number | null;
  course: number | null;
  battery: number | null;
  source: string;
  place_id: string | null;
  place_name: string | null;
  /** At Casa's Home place, through the visit machine's hysteresis. */
  home: boolean;
  /** The open visit is a silence, not a whereabouts. */
  gap: boolean;
  /**
   * At a saved place (not a gap) and the collector has reported no exit from
   * it since this fix: silence here means "still there". See HELD_MAX_MS.
   * Also true when the phone armed its departure geofence at this fix and has
   * not reported leaving it (`held_by: 'departure'`).
   */
  held: boolean;
  /** Why `held`: a saved place, the departure geofence, or not held. */
  held_by: 'place' | 'departure' | null;
}

/** Casa's Home against HA's `zone.home`. See `People.homeDrift()`. */
export interface HomeDrift {
  /** True when both exist and agree within 10 m of centre and 1 m of radius. */
  ok: boolean;
  reason: string | null;
  casa_radius_m: number | null;
  ha_radius_m: number | null;
  centre_m: number | null;
}

/** One trigger and how many points carried it. */
export interface TriggerCount { trigger: string; count: number }

/** One person's recent cadence, as provenance rather than as geometry. */
export interface TriggerBreakdown {
  /** Start of the window these counts cover. */
  since_ms: number;
  /** Points stored in the window, whatever woke them. */
  total: number;
  /** Points carrying no trigger: the HA path, or a build older than the field. */
  untagged: number;
  /** Highest count first. */
  triggers: TriggerCount[];
}

export interface TriggerSummary {
  since_ms: number;
  /** person key -> breakdown. A person with no points in the window is absent. */
  people: Record<string, TriggerBreakdown>;
}

export interface IngestPoint {
  person: string;
  ts_ms: number;
  lat: number;
  lon: number;
  accuracy?: number | null;
  speed?: number | null;
  course?: number | null;
  battery?: number | null;
  source: string;
  /**
   * What woke the phone for this fix, as the phone reported it: 'burst', 'slc',
   * 'place', or absent.
   *
   * PROVENANCE, NOT INPUT. It is stored and it is counted, and nothing else in
   * this file may ever read it — the moment it influences `shouldStore`, place
   * resolution or the visit machine, the measurement starts perturbing the
   * thing being measured, and the question it exists to answer ("was that
   * 5-minute morning a duty-cycled burst or the spine's 300 s floor") stops
   * being answerable from the data.
   *
   * The HA-sourced path never sets it and never will.
   */
  trigger?: string | null;
  /**
   * Which burst this fix was captured during — the burst's start, epoch
   * SECONDS — or absent. Joins a point to its `collector_events` rows.
   * Provenance like `trigger`: stored, never read by anything that decides.
   */
  burst?: number | null;
}

/** One persisted collector decision. See `collector_events` below. */
export interface CollectorEventRow {
  id: number;
  person: string;
  device: string | null;
  event_id: string;
  ts: number;
  received_ms: number;
  kind: string;
  reason: string | null;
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
  unknown_keys: string | null;
}

/** What `recordCollectorEvents` is handed: the parsed wire shape. */
export interface CollectorEventWrite {
  id: string; ts_ms: number; kind: string; reason: string | null; burst: number | null;
  speed: number | null; accuracy: number | null; lat: number | null; lon: number | null;
  radius: number | null; place: string | null; motion: string | null;
  motion_access: string | null; age_sec: number | null; unknown_keys: string[];
}

/**
 * How long a hole between fixes has to be before it is reported as a hole.
 *
 * This rule is PLACE-AWARE, and that is the whole of it. The first version
 * closed the open visit on any gap this long, which assumed the 60-second
 * cadence of a live companion app. HA's recorder samples a parked phone about
 * once every 44 minutes, so every workday and every night exceeded two hours:
 * a nine-hour day at the office came back as "Work, 12 minutes" plus a
 * nine-hour hole attributed to nobody, and because the backfill runs exactly
 * once that corruption was permanent.
 *
 * So: a fix arriving after a gap that resolves to the SAME place CONTINUES the
 * open visit — the person was plausibly there the whole time, and the stay is
 * the thing being measured. Only a gap whose new fix resolves to a DIFFERENT
 * place closes the open visit, at the last fix actually inside it, and the
 * unknown interval between the two is written as its own `gap` row.
 */
const VISIT_GAP_MS = 2 * 60 * 60 * 1000;

/**
 * HELD AT A PLACE: how long silence inside a saved place still counts as
 * "there", not "stale" (2026-12-03).
 *
 * A phone sitting still sends nothing: the collector throttles at rest and
 * iOS only wakes it on a region EXIT or a significant change. So inside a
 * saved place silence is the expected signal, and the geofence is what would
 * break it. Measured on Devon's casa:ios reports + collector events over the
 * 7 days to 2026-12-04: 722 gaps between reports while inside a place, 20 of
 * them over 45 min, the longest 9.6 h (overnight at home; then 7.0, 6.9,
 * 6.2 h at home and 3.6 h at work). Outside a place: 946 gaps, 1 over 45 min.
 * 12 h covers every observed night with margin and still faults within a
 * waking day; past it the person reads stale ("phone hasn't reported"), and
 * the browser's 24 h SILENT_MS bar is the next fuse after that.
 *
 * NOT a fabrication: it only ever holds the place the last accepted fix put
 * them in, never an away stretch (that is VISIT_GAP_MS's unreported rule),
 * and a collector `edge` EXIT for that place after the fix ends it at once.
 *
 * Counted from the last CONTACT, not the last fix, and since 2026-12-11 Casa
 * keeps that contact current itself: while held, phone health asks for a
 * check-in every 20 min (src/phone-health.ts KEEP_UP_MS) and an answer is a
 * confirmation (`PersonLive.confirmed_ms`, "Still there at 9:40 AM"). So this
 * fuse only blows for a phone that has really stopped answering.
 */
export const HELD_MAX_MS = 12 * 60 * 60 * 1000;

/** Stationary-silence rule (see `heldGap`): a last fix at or above this speed was mid-move. */
export const HELD_SLOW_MPS = 2;
/** The next fix must surface within this of the last one for the silence to read as "stayed". */
export const HELD_NEAR_M = 1500;

/**
 * A COLLAR's own fuses (Tractive power-saving: it reports every 8-12 h when
 * idle at home and every few minutes when moving). Both count from the
 * device's real report time (`PersonLive.report_ms`), never from Casa's own
 * heartbeat re-store of an unchanged HA state.
 *  - position old: the dot is not "now" any more; shown as "hasn't reported since".
 *  - silent: nothing at all from the collar, even last seen at Home; a push.
 */
export const COLLAR_POSITION_OLD_MS = 2 * 60 * 60 * 1000;
export const COLLAR_SILENT_MS = 12 * 60 * 60 * 1000;
/** An unchanged-coordinates tracker update with no sensor report this close to it is a heartbeat, not a fix. */
export const COLLAR_HEARTBEAT_SLACK_MS = 2 * 60 * 1000;

/** Collector edge reasons that mean "the phone saw itself leave the place". */
const EXIT_EDGES = ['exit', 'departure_exit'];
/**
 * Collector edge reasons that mean "CLMonitor says the phone entered this
 * saved place". `arrive` is the honoured entry (it carries no fix; its point
 * follows through captureCurrent); `ignored_*` are entries the phone's own
 * burst policy set aside, recorded WITH the fix it judged them by. Only an edge
 * carrying a fix can vouch for an arrival on its own (place-alerts
 * `earlyArrival()`).
 */
const ENTRY_EDGES = ['arrive', 'ignored_moving', 'ignored_outside'];

/*
 * HELD BY THE DEPARTURE GEOFENCE (2026-12-04 15:32Z, Vida: parked at an
 * unsaved spot, her phone armed its departure geofence and went quiet, and
 * the 60 min not-held fuse made her `unavailable` while she sat there; see
 * docs/ops/incident-2026-12-04-casa-vida-unavailable.md).
 *
 * The collector draws a circle around wherever it settles (`departure_armed`,
 * CollectorController.armDeparture) and starts a burst the moment the phone
 * leaves it. That is the same "silence means still there" promise a saved
 * place's exit geofence makes, so it earns the same hold. The bounds below
 * mirror CollectorBurstPolicy: an armed event outside them is not one the
 * phone would send, and is not trusted.
 */
/** CollectorBurstPolicy.anchorAccuracyMax: a worse anchor is no anchor. */
const DEPARTURE_ANCHOR_ACCURACY_MAX = 200;
/** CollectorBurstPolicy.departureRadiusMax. */
const DEPARTURE_RADIUS_MAX = 400;
/** A fix faster than this (m/s) is moving, not resting inside the circle. */
const DEPARTURE_STILL_MPS = 2;
/**
 * Collector events after the arm that mean the circle no longer vouches:
 * leaving it or any place (edge exit), a burst starting (the phone thinks it
 * is moving), a later failed arm, or the collector standing down (stop()
 * removes every condition and records these).
 */
const DEPARTURE_CLEARS_SQL = `(kind='burst_start'
  OR (kind='edge' AND reason IN (${EXIT_EDGES.map((r) => `'${r}'`).join(',')}))
  OR kind='departure_unarmed' OR kind='session_released'
  OR (kind='burst_end' AND reason='stopped'))`;

/**
 * How far ahead of now a point's timestamp may be.
 *
 * A single point stamped in the future froze derivation until the wall clock
 * caught up: `forward` is `ts >= last.ts`, so every real fix after it counted
 * as out-of-order and derived nothing, while `live()` reported the frozen
 * position as fresh because `now - last.ts` was negative. Five minutes covers
 * ordinary clock skew between a phone and this container; past that the
 * timestamp is wrong and the point is refused rather than stored.
 *
 * EXPORTED because the ingest route needs the same number, and for a while it
 * had a different one: the route allowed 24 hours, the store 5 minutes, so
 * every point in between passed the route and was refused by the store and
 * the route's own bound was unreachable dead code. The comment justifying the
 * day was wrong too — these are epoch timestamps, and crossing a time zone
 * does not change an epoch. One number, in one place, with one reason.
 */
export const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
/** person_contact is written at most this often per person (noteContact). */
export const CONTACT_WRITE_MS = 60_000;

/** `track()` and the timeline never hand the browser more than this. */
export const TRACK_MAX = 5000;

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
                 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'] as const;

const R_EARTH_M = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A number from an untrusted attribute, or null.
 *
 * `Number(null)` is 0, not NaN. HA sends an explicit `"gps_accuracy": null`
 * when the platform has no accuracy to report and `"battery_level": null`
 * when the sensor is off, and reading those with `Number()` stored a null
 * accuracy as a PERFECT fix and rendered the phone as flat. The same mistake
 * had already been caught once in `batteryOf`; this is the helper that stops
 * it being made a third time.
 */
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ------------------------------------------------------------------ pure ---

/** What the fault bar says when Casa's Home and zone.home disagree: only the
 *  fields that differ (radius beyond 1 m, centres beyond 10 m), in feet. */
export function homeDriftReason(casaRadiusM: number, haRadiusM: number, centreM: number): string {
  const bits: string[] = [];
  if (Math.abs(casaRadiusM - haRadiusM) > 1) bits.push(`radius ${fmtDistance(casaRadiusM)} vs ${fmtDistance(haRadiusM)}`);
  if (centreM > 10) bits.push(`centres ${fmtDistance(centreM)} apart`);
  return `Home differs from zone.home: ${bits.join(', ')}`;
}

/** Great-circle distance in metres. */
export function haversineM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const dLat = rad(bLat - aLat);
  const dLon = rad(bLon - aLon);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/* ----------------------------------------------------------------- speed --- */

/** Faster than this is not a person in a car; ~250 mph. Rejects teleports and bad speed fields. */
export const MAX_PLAUSIBLE_MPS = 112;
/** A live speed needs a fix this fresh; older and the person may have stopped. */
export const SPEED_FRESH_MS = 150_000;
/** Two fixes closer in time than this say nothing about speed (GPS jitter / 100 ms apart). */
export const SPEED_MIN_DT_MS = 4_000;
/** ...and further apart than this are a guess, not a measurement. */
export const SPEED_MAX_DT_MS = 120_000;

export interface SpeedFix {
  ts: number; lat: number; lon: number;
  accuracy?: number | null; speed?: number | null;
}

/**
 * SPEED BETWEEN TWO FIXES in m/s, or null when the pair cannot support one.
 *
 * Refused: out of order, too close or too far apart in time, a displacement
 * inside the fixes' own error radii (that is jitter, and dividing it by a few
 * seconds invents a drive), or a result no vehicle reaches.
 */
export function pairSpeedMps(a: SpeedFix, b: SpeedFix): number | null {
  const dt = b.ts - a.ts;
  if (!(dt >= SPEED_MIN_DT_MS && dt <= SPEED_MAX_DT_MS)) return null;
  const m = haversineM(a.lat, a.lon, b.lat, b.lon);
  const acc = (f: SpeedFix) => (typeof f.accuracy === 'number' && Number.isFinite(f.accuracy) && f.accuracy > 0 ? f.accuracy : 0);
  if (m <= acc(a) + acc(b)) return null;
  const v = m / (dt / 1000);
  return v <= MAX_PLAUSIBLE_MPS ? v : null;
}

/** The phone's own speed, or null: absent, negative (CoreLocation's "invalid"), NaN or implausible. */
export function reportedSpeedMps(f: { speed?: number | null }): number | null {
  const v = f.speed;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_PLAUSIBLE_MPS) return null;
  return v;
}

/**
 * HOW FAST SOMEONE IS MOVING NOW. `fixes` newest first.
 *
 * Reported speed (Doppler, from the phone) wins when the newest fix carries
 * it. Otherwise it is derived from the newest fix and the nearest older one
 * that forms a trustworthy pair; an older fix that produces an implausible
 * jump is skipped as an outlier, up to two of them. A newest fix older than
 * SPEED_FRESH_MS yields null whatever it says: the person may have stopped.
 */
export function liveSpeed(fixes: SpeedFix[], now: number): { mps: number; src: 'reported' | 'derived' } | null {
  const cur = fixes[0];
  if (!cur || cur.ts > now + FUTURE_TOLERANCE_MS || now - cur.ts > SPEED_FRESH_MS) return null;
  const rep = reportedSpeedMps(cur);
  if (rep !== null) return { mps: rep, src: 'reported' };
  for (const older of fixes.slice(1, 4)) {
    const v = pairSpeedMps(older, cur);
    if (v !== null) return { mps: v, src: 'derived' };
  }
  return null;
}

/** Initial compass bearing from a→b, as a 16-point label: 'NW'. */
export function bearingOf(aLat: number, aLon: number, bLat: number, bLon: number): string {
  const f1 = rad(aLat);
  const f2 = rad(bLat);
  const dl = rad(bLon - aLon);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 22.5) % 16]!;
}

/** Initial bearing a→b in degrees, 0 = north, clockwise. */
export function bearingDeg(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const f1 = rad(aLat);
  const f2 = rad(bLat);
  const dl = rad(bLon - aLon);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/* ---------------------------------------------------------------------------
 * LIVE FIXES: what the Map animates (docs/live-tracking.md).
 * ------------------------------------------------------------------------- */

/** How far back the live window reaches: four of the phone's 30 s uploads. */
export const LIVE_FIXES_MS = 120_000;
/** At most this many fixes per person on the wire. */
export const LIVE_FIXES_MAX = 16;
/** An identical position this soon after a fix is a relay of it (same rule as trips.ts RELAY_MS). */
export const LIVE_RELAY_MS = 60_000;
/**
 * HA's tracker sometimes re-relays an OLD casa:ios fix (same lat, lon AND
 * accuracy) stamped minutes to hours late (seen up to ~5 h). A non-casa point
 * that exactly copies an earlier casa fix of the same person from within this
 * window is that relay, whatever the delay: ignored at ingest and at read.
 */
export const LATE_RELAY_WINDOW_MS = 6 * 3600_000;

export interface LiveFix {
  ts: number; lat: number; lon: number;
  accuracy: number | null;
  /** The phone's own m/s, or null (absent, invalid, implausible). */
  speed: number | null;
  /** The phone's own course in degrees, or null (absent or CoreLocation's -1). */
  course: number | null;
}

export interface LiveFixRow {
  ts: number; lat: number; lon: number;
  accuracy?: number | null; speed?: number | null; course?: number | null;
  source: string;
}

/**
 * The relay-free live stream, oldest first.
 *
 * Home Assistant's companion tracker re-reports the phone's own fix: the SAME
 * coordinates, stamped up to a second later (measured on Vida's drives:
 * 0.6 s and 0.8 s after the casa:ios fix it copies), with no speed and no
 * course. Stored, it is a legitimate row; animated, it reads as "stopped
 * dead for a second" and wipes the heading. So a non-casa fix is dropped
 * when it repeats the position of any earlier fix inside LIVE_RELAY_MS, and
 * every fix sharing a timestamp with an earlier one is dropped (a retry).
 *
 * An HA fix with coordinates of its OWN is kept: it is a real reading taken
 * between two of the phone's, and it is newer than the casa fix before it.
 * One that is OLDER than the newest casa fix cannot be the live position at
 * all and is dropped (the input is sorted, so this only bites when rows
 * arrive interleaved).
 */
export function liveFixes(rows: readonly LiveFixRow[]): LiveFix[] {
  const sorted = rows
    .filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.lat) && Number.isFinite(r.lon))
    .slice()
    .sort((a, b) => a.ts - b.ts || (a.source.startsWith('casa:') ? -1 : 1));
  const kept: LiveFixRow[] = [];
  let lastCasa = -Infinity;
  for (const r of sorted) {
    const casa = r.source.startsWith('casa:');
    if (kept.some((k) => k.ts === r.ts)) continue;
    if (!casa) {
      if (r.ts < lastCasa) continue;
      if (kept.some((k) => k.lat === r.lat && k.lon === r.lon && r.ts - k.ts <= LIVE_RELAY_MS)) continue;
    } else lastCasa = Math.max(lastCasa, r.ts);
    kept.push(r);
  }
  return kept.slice(-LIVE_FIXES_MAX).map((r) => {
    const sp = reportedSpeedMps(r);
    const c = r.course;
    return {
      ts: r.ts, lat: r.lat, lon: r.lon,
      accuracy: typeof r.accuracy === 'number' && Number.isFinite(r.accuracy) ? r.accuracy : null,
      speed: sp === null ? null : Math.round(sp * 100) / 100,
      course: typeof c === 'number' && Number.isFinite(c) && c >= 0 && c < 360 ? Math.round(c * 10) / 10 : null,
    };
  });
}

/** Below this the phone is not travelling: no heading is claimed. */
export const HEADING_MIN_MPS = 1;

/**
 * Direction of travel from the live fixes (oldest first), or null. The phone's
 * own course wins while it reports moving; otherwise the bearing of the
 * newest displacement larger than both fixes' error radii.
 */
export function liveHeading(fixes: readonly LiveFix[]): number | null {
  const cur = fixes[fixes.length - 1];
  if (!cur) return null;
  if (cur.course !== null && cur.speed !== null && cur.speed >= HEADING_MIN_MPS) return cur.course;
  if (cur.speed !== null && cur.speed < HEADING_MIN_MPS) return null;
  for (let i = fixes.length - 2; i >= 0; i--) {
    const a = fixes[i]!;
    const m = haversineM(a.lat, a.lon, cur.lat, cur.lon);
    if (m > (a.accuracy ?? 0) + (cur.accuracy ?? 0) && m > 5) {
      return Math.round(bearingDeg(a.lat, a.lon, cur.lat, cur.lon) * 10) / 10;
    }
  }
  return null;
}

/**
 * Which place a fix is in, or null for away.
 *
 * The smallest radius wins when places overlap. Home has a 100 m radius and
 * sits inside anything larger a person might later draw ("the neighbourhood",
 * "the street my parents live on"); resolving to the big one would collapse every
 * arrival home into a stay in the wrapper and the timeline would lose the
 * edge it is built from.
 */
export function resolvePlace(places: Place[], lat: number, lon: number): Place | null {
  let best: Place | null = null;
  let bestD = Infinity;
  for (const p of places) {
    const d = haversineM(lat, lon, p.lat, p.lon);
    if (d > p.radius_m) continue;
    if (best === null
      || p.radius_m < best.radius_m
      // Deterministic tie-break, so two places with the same radius do not
      // flip between restarts and manufacture visit churn.
      || (p.radius_m === best.radius_m && (d < bestD || (d === bestD && p.id < best.id)))) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

/**
 * Is this point worth a row?
 *
 * A parked phone reports every few seconds. Four ways in: nothing stored yet,
 * the resolved place changed, enough time has passed, or it actually moved.
 *
 * `placeChanged` short-circuits everything else and that is deliberate — a
 * place change is the edge the whole timeline is derived from, and an arrival
 * that lands two metres from the last fix (walking in from the drive, where
 * the previous point was already inside the 100 m home radius... or just a
 * GPS wobble across the boundary) is exactly the point that must not be
 * dropped. Dropping it would leave the visit open forever.
 */
/** While a live-tracking window is open the throttle keeps a fix every 2 s / 3 m. */
export const LIVE_MIN_SEC = 2;
export const LIVE_MIN_METRES = 3;

export function shouldStore(
  prev: TrackPoint | null,
  next: { ts: number; lat: number; lon: number },
  minMetres: number,
  minSec: number,
  placeChanged: boolean,
): boolean {
  if (!prev) return true;
  if (placeChanged) return true;
  if (Math.abs(next.ts - prev.ts) >= minSec * 1000) return true;
  return haversineM(prev.lat, prev.lon, next.lat, next.lon) >= minMetres;
}

/**
 * Reduce a track to at most `max` points while keeping its shape.
 *
 * Even sampling was the first attempt and it was wrong: every third point of a
 * drive round a lake draws a straight line across the lake. This is
 * Douglas–Peucker driven by a point budget instead of a tolerance — repeatedly
 * keep whatever point is furthest from the line it currently sits on — so the
 * corners survive and the long straight stretches are the parts that go. The
 * endpoints are always kept, because "where the day started and ended" is the
 * one thing a reader checks first.
 *
 * Deviation is measured in degrees with longitude scaled by cos(lat), not in
 * metres: only the ORDER of the deviations matters here, and a haversine per
 * candidate per iteration is a lot of trigonometry for a ranking.
 */
export function thinTrack(points: TrackPoint[], max: number): TrackPoint[] {
  const n = points.length;
  if (max <= 0) return [];
  if (n <= max) return points.slice();
  if (max === 1) return [points[0]!];

  const kx = Math.cos(rad(points[n >> 1]!.lat)) || 1;
  const keep = new Set<number>([0, n - 1]);
  interface Seg { lo: number; hi: number; idx: number; d: number }
  // Kept sorted ascending by deviation so the next split is always pop().
  const segs: Seg[] = [];

  const consider = (lo: number, hi: number): void => {
    if (hi - lo < 2) return;
    const a = points[lo]!;
    const b = points[hi]!;
    const ax = a.lon * kx;
    const ay = a.lat;
    const dx = b.lon * kx - ax;
    const dy = b.lat - ay;
    const len2 = dx * dx + dy * dy;
    let idx = -1;
    let best = -1;
    for (let i = lo + 1; i < hi; i++) {
      const p = points[i]!;
      const px = p.lon * kx;
      const py = p.lat;
      let d: number;
      if (len2 === 0) {
        d = Math.hypot(px - ax, py - ay);
      } else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      }
      if (d > best) {
        best = d;
        idx = i;
      }
    }
    if (idx < 0) return;
    let at = segs.length;
    while (at > 0 && segs[at - 1]!.d > best) at--;
    segs.splice(at, 0, { lo, hi, idx, d: best });
  };

  consider(0, n - 1);
  while (keep.size < max) {
    const s = segs.pop();
    if (!s) break;
    keep.add(s.idx);
    consider(s.lo, s.idx);
    consider(s.idx, s.hi);
  }
  return [...keep].sort((a, b) => a - b).map((i) => points[i]!);
}

/* ------------------------------------------------------- stays & journeys ---
 *
 * Derived on read. Nothing below writes anything, there is no table and there
 * is no migration — the long argument is docs/design/map/proposal.md §6a; the
 * short one is that a journey holds no fact of its own (its endpoints and
 * duration ARE the away row, its route is the slice of the day's track the
 * timeline response already carries), and the visit machine deletes and
 * rewrites rows in four places, every one of which would need a journey
 * fix-up.
 */

/** The row's own window, with an open row running to `now`. */
const visitWindow = (v: Pick<Visit, 'arrived_ms' | 'left_ms'>, nowMs: number):
{ from: number; to: number } => ({
  from: v.arrived_ms,
  to: v.left_ms ?? nowMs,
});

/**
 * The fixes that fall inside one timeline row.
 *
 * Coordinate-less points are dropped here rather than relied on being absent:
 * the one input that must never produce a journey is a row the phone said
 * nothing inside, and a point with no position is not evidence of movement.
 */
export function fixesInVisit(
  track: readonly TrackPoint[],
  v: Pick<Visit, 'arrived_ms' | 'left_ms'>,
  nowMs = Date.now(),
): TrackPoint[] {
  const { from, to } = visitWindow(v, nowMs);
  return (track ?? []).filter(
    (t) => t != null && t.lat != null && t.lon != null && t.ts >= from && t.ts <= to,
  );
}

/**
 * WHAT A TIMELINE ROW IS. Three answers, decided in this order.
 *
 * Read the order as the safety argument, because it is one:
 *
 *  1. A GAP IS NEVER A JOURNEY, and that is STRUCTURAL rather than a
 *     threshold. The store writes a hole with `lat`/`lon` NULL deliberately —
 *     "a hole has no position" — so a row with no coordinates cannot be
 *     promoted however long it lasted. Both guards are here on purpose: the
 *     `gap` flag, and the absence of coordinates. Treating a silence as
 *     travel is the bug that once merged ten days of real history into a
 *     single open away row 238 hours long, about somebody who slept at home
 *     every one of those nights.
 *  2. A named place is a stay. Nothing about a place is ever a trip.
 *  3. An away row is promoted ONLY on the strength of fixes that moved: at
 *     least two of them, more than one place radius apart end to end. An
 *     interval on its own promotes nothing, ever. If anyone "simplifies" this
 *     into "an away row is a trip", the 238-hour bug is back in a new
 *     costume.
 *
 * The threshold reuses the one place radius rather than inventing a second
 * number: travel means ending up further from where you started than a place
 * is wide.
 */
export function visitKind(
  v: Pick<Visit, 'gap' | 'place_id' | 'lat' | 'lon'>,
  pts: readonly Pick<TrackPoint, 'lat' | 'lon'>[],
  radiusM = env.placeRadiusM,
): Visit['kind'] {
  if (v.gap) return 'gap';
  if (v.place_id != null) return 'stay';
  /* No position on the row at all. It is not a hole — only the store gets to
     say that — but it is certainly not evidence of travel, so it falls
     through to the safe answer rather than being promoted. */
  if (v.lat == null || v.lon == null) return 'stay';
  if (pts.length < 2) return 'stay';
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  return haversineM(a.lat, a.lon, b.lat, b.lon) > radiusM ? 'journey' : 'stay';
}

/**
 * WHERE A JOURNEY ROW ACTUALLY MOVED (2026-12-16).
 *
 * The store opens an away row when someone leaves a saved place and closes it
 * only at the next saved place or the next hole. Arriving somewhere UNSAVED
 * therefore ends nothing: Vida's drive from Wolffs on 2026-12-16 was 15
 * minutes of 40-64 mph and then a phone parked for 50 minutes in one spot,
 * all one row, and the trip card said "7:46 AM – 8:50 AM · 11 mi · 1h 4m ·
 * top 64 mph · rough route". Every figure was computed faithfully off the
 * wrong interval: the duration counted the parking, the average could not
 * stand (most of the row's time had no movement), and the 40-minute silence
 * while parked was drawn as a dashed "rough" leg of the route.
 *
 * So a journey row is cut, on read, at every STOP inside it, by the same rule
 * src/trips.ts uses for the drive push (its rule 2): a run of fixes all
 * within `radiusM` of the run's first fix spanning at least `minMs`. A stop
 * becomes an unnamed stay (its area named like any other); what lies between
 * stops is re-judged by `visitKind` and stays a journey only if it still
 * moved. A move keeps its door-to-door distance: it runs to the stop's FIRST
 * fix. A red light or a crawl through traffic is shorter than `minMs` or
 * wider than `radiusM` and never splits a drive.
 *
 * Every piece keeps the stored row's id (it is a slice of that row; nothing
 * is written). A row with no stop inside comes back unchanged, as one piece.
 */
export const JOURNEY_STOP_MIN_MS = 5 * 60_000;
export const JOURNEY_STOP_RADIUS_M = 120;

export function splitJourney(
  v: Visit,
  pts: readonly TrackPoint[],
  window: { from: number; to: number } = { from: -Infinity, to: Infinity },
  radiusM = env.placeRadiusM,
  stopRadiusM = JOURNEY_STOP_RADIUS_M,
  minMs = JOURNEY_STOP_MIN_MS,
): Visit[] {
  const p = pts.filter((t) => Number.isFinite(t.ts) && Number.isFinite(t.lat) && Number.isFinite(t.lon))
    .slice().sort((a, b) => a.ts - b.ts);
  const n = p.length;
  if (v.kind !== 'journey' || n < 3) return [v];
  const stops: Array<[number, number]> = [];
  for (let i = 0; i < n;) {
    const a = p[i]!;
    let j = i + 1;
    while (j < n && haversineM(a.lat, a.lon, p[j]!.lat, p[j]!.lon) <= stopRadiusM) j++;
    if (j - 1 > i && p[j - 1]!.ts - a.ts >= minMs) { stops.push([i, j - 1]); i = j; } else i++;
  }
  if (!stops.length) return [v];

  const end = v.left_ms;
  const piece = (from: number, to: number | null, kind: Visit['kind'], at: readonly TrackPoint[]): Visit => {
    const lat = kind === 'stay' ? at.reduce((s, q) => s + q.lat, 0) / at.length : v.lat;
    const lon = kind === 'stay' ? at.reduce((s, q) => s + q.lon, 0) / at.length : v.lon;
    const clipEnd = Math.min(to ?? Date.now(), window.to);
    return {
      ...v,
      arrived_ms: from,
      left_ms: to,
      minutes: Math.max(0, Math.round((clipEnd - Math.max(from, window.from)) / 60_000)),
      lat, lon,
      area_name: kind === 'stay' && lat != null && lon != null ? namedArea(lat, lon) : v.area_name,
      kind,
    };
  };
  const out: Visit[] = [];
  const push = (x: Visit) => {
    if (x.left_ms !== null && x.left_ms <= x.arrived_ms) return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === 'stay' && x.kind === 'stay') { prev.left_ms = x.left_ms; prev.minutes += x.minutes; return; }
    out.push(x);
  };
  let cursor = 0;            // first fix not yet placed in a stop
  let at = v.arrived_ms;     // where the next piece begins
  for (const [lo, hi] of stops) {
    if (lo > 0) {
      const move = p.slice(Math.max(0, cursor - 1), lo + 1);
      push(piece(at, p[lo]!.ts, visitKind(v, move, radiusM), move));
      at = p[lo]!.ts;
    }
    const stopEnd = hi === n - 1 ? end : p[hi]!.ts;
    push(piece(at, stopEnd, 'stay', p.slice(lo, hi + 1)));
    if (stopEnd === null) return out;
    at = stopEnd;
    cursor = hi + 1;
  }
  if (at !== end) {
    const move = p.slice(Math.max(0, cursor - 1));
    push(piece(at, end, visitKind(v, move, radiusM), move));
  }
  return out;
}

/* ------------------------------------------------- asking a phone to report -
 *
 * casa had NO rate limiting anywhere before this, so there is no helper to
 * reuse and this is written to be read.
 */

export interface LocateVerdict {
  /** True only when a call should actually be made. */
  ok: boolean;
  /** When this phone may be asked again. Always present, allowed or not. */
  next_allowed_ms: number;
  /** Why not, when not. */
  reason?: 'rate_limited';
}

/**
 * Three limits, and the reason there are three rather than one.
 *
 * A per-phone floor stops one row being hammered. A household floor stops a
 * fast thumb down a list of three fanning out into three pushes in a second —
 * which the per-phone floor alone would happily allow. An hourly cap stops
 * anything that gets past both from running all day. Every one of them is an
 * answer to a tap: THERE IS NO TIMER, and nothing may add one. casa must not
 * poke anybody's phone in the background.
 *
 * In memory on purpose. A restart forgets, which is the right failure
 * direction for a limiter whose job is to damp a human thumb rather than to
 * enforce a quota — and persisting it would mean a schema and a migration for
 * a number that is meaningless an hour later.
 */
export class LocateLimiter {
  /** Last allowed request per member key. */
  private readonly last = new Map<string, number>();
  /** Allowed request timestamps per member key, within the last hour. */
  private readonly hour = new Map<string, number[]>();
  /** Last allowed request to anybody. */
  private lastAny = 0;

  constructor(
    private readonly perSec = env.locateMinSec,
    private readonly householdSec = env.locateHouseholdMinSec,
    private readonly maxPerHour = env.locateMaxPerHour,
  ) {}

  /**
   * May this phone be asked right now? Does NOT consume the slot — call
   * `took()` once the call has actually been made, so a request that dies on
   * a prefix check or an upstream refusal does not spend anybody's budget.
   */
  check(key: string, nowMs = Date.now()): LocateVerdict {
    const perFloor = (this.last.get(key) ?? -Infinity) + this.perSec * 1000;
    const anyFloor = this.lastAny === 0 ? -Infinity : this.lastAny + this.householdSec * 1000;
    const recent = (this.hour.get(key) ?? []).filter((t) => nowMs - t < 3_600_000);
    // At the cap, the next slot is when the OLDEST of the hour's requests
    // falls out of the window — a rolling hour, not a bucket that empties.
    const hourFloor = recent.length >= this.maxPerHour
      ? (recent[0] ?? nowMs) + 3_600_000
      : -Infinity;
    const next = Math.max(perFloor, anyFloor, hourFloor);
    if (next > nowMs) return { ok: false, next_allowed_ms: next, reason: 'rate_limited' };
    return { ok: true, next_allowed_ms: nowMs + this.perSec * 1000 };
  }

  /** Record a request that really went out. */
  took(key: string, nowMs = Date.now()): void {
    this.last.set(key, nowMs);
    this.lastAny = nowMs;
    const recent = (this.hour.get(key) ?? []).filter((t) => nowMs - t < 3_600_000);
    recent.push(nowMs);
    this.hour.set(key, recent);
  }

  /** How many of this phone's hourly allowance are spent. For the audit. */
  usedThisHour(key: string, nowMs = Date.now()): number {
    return (this.hour.get(key) ?? []).filter((t) => nowMs - t < 3_600_000).length;
  }
}

/* ------------------------------------------- casa's own collector: the door -
 *
 * Three pieces, all pure or in-memory, all exercised directly by the
 * self-tests: what counts as an implausible fix, how many requests one
 * credential may make, and the count of everything that was refused.
 *
 * They are separate from the `location*` throttle above on purpose. That one
 * is process-global and also governs the Home Assistant path for the two
 * household members who are not collecting; these only ever see a point that
 * arrived on /api/v1/ingest/location.
 */

/**
 * Is this fix impossible, given the one before it?
 *
 * Returns the reason, or null when the fix is plausible. Three refusals, each
 * for a fix that is not a position rather than one that is merely coarse:
 *
 *  · `null_island` — 0,0. `fixOf()` already refuses it on the HA path,
 *    because `{latitude: null, longitude: 5}` once arrived as a point in the
 *    Gulf of Guinea and anchored a trail and a distance-from-home.
 *  · `bad_accuracy` — a negative radius, which is not a measurement at all.
 *  · `coarse_fix` — a radius so large the fix names a county. Refused like
 *    the others, but ROUTINE (see `INGEST_ROUTINE`): iOS hands out a
 *    cell-tower fix of ±14 km when it wakes the app with no GPS, and that is
 *    an honest answer, not a wrong one. Distinct from
 *    `locationPlaceAccuracyMax`, which keeps a coarse fix and only forbids it
 *    to change which place somebody is at.
 *  · `implausible_speed` — further from the previous fix than anything can
 *    travel in the time between them. This is the one that catches a cached
 *    fix from last week stamped `now`, or a transposed coordinate.
 *
 * TWO GUARDS KEEP THE SPEED TEST FROM FIRING ON NOISE, and both matter more
 * than the speed limit itself. It is only applied when the pair is more than
 * a kilometre apart — 50 m of jitter between two fixes 100 ms apart is
 * 1800 km/h and is not a teleport — and a sub-second interval is judged as
 * one second rather than dividing by something near zero. An out-of-order or
 * same-instant pair is not judged at all: those are stored-but-derive-nothing
 * by design, and refusing them here would drop a retried point.
 */
export function implausibleFix(
  prev: { ts: number; lat: number; lon: number } | null,
  next: { ts: number; lat: number; lon: number; accuracy?: number | null },
  maxKmh = env.ingestMaxKmh,
  maxAccuracyM = env.ingestMaxAccuracyM,
): string | null {
  if (next.lat === 0 && next.lon === 0) return 'null_island';
  const acc = next.accuracy;
  if (acc !== undefined && acc !== null && Number.isFinite(acc)) {
    if (acc < 0) return 'bad_accuracy';
    if (acc > maxAccuracyM) return 'coarse_fix';
  }
  if (!prev) return null;
  const dt = next.ts - prev.ts;
  if (dt <= 0) return null;
  const metres = haversineM(prev.lat, prev.lon, next.lat, next.lon);
  if (metres <= 1000) return null;
  const kmh = (metres / 1000) / (Math.max(dt, 1000) / 3_600_000);
  return kmh > maxKmh ? 'implausible_speed' : null;
}

/**
 * Refusals that are ROUTINE and must never be counted as faults.
 *
 * A parked phone reports constantly and most of those points are the same
 * point, so `throttled` and `duplicate` are the normal case — counting them
 * would put an amber bar on the Map tab permanently, which is the failure
 * mode of every alarm nobody can clear. Everything else is a fault by
 * default, including a reason added later: a new refusal nobody counted is
 * exactly the silent filter this counter exists to prevent.
 */
export const INGEST_ROUTINE: ReadonlySet<string> = new Set(['throttled', 'duplicate',
  /* The person paused sharing. Their phone keeps sending (no native change)
     and every one of those is refused on purpose — counting them would put
     an amber "couldn't be used" bar on the map for the whole pause. */
  'paused',
  /* A cell-tower fix (±14 km) from an iOS wake without GPS. It is refused —
     it is not a position worth a trail point — but it is the phone telling
     the truth about a vague fix, not a reading that is WRONG. Counting it put
     "2 locations from Devon's phone couldn't be used" on the map for a day
     on 2026-12-09 while every point of his drive home had been stored. */
  'coarse_fix']);

/** True when this refusal means a reading was WRONG, not merely redundant. */
export const isIngestFault = (reason: string | undefined | null): boolean =>
  typeof reason === 'string' && reason !== '' && !INGEST_ROUTINE.has(reason);

export interface RefusalSummary {
  /** The start of the window these counts cover. */
  since_ms: number;
  /** Refused points in the window, across everybody. */
  total: number;
  people: Array<{
    key: string;
    count: number;
    last_ms: number;
    /** reason → how many, so the bar can be explained without the log. */
    reasons: Record<string, number>;
  }>;
}

/**
 * EVERY REFUSED FIX IS COUNTED, AND THE COUNT IS PUT ON THE SCREEN.
 *
 * Devon's standing rule, not a nicety: "I would rather they not fire if
 * there's an issue so that we could see issues with the system." A filter
 * that silently drops bad points is a paper-over — the trail looks fine and
 * the phone looks fine and nobody learns that a clock is wrong or that a
 * build is sending coordinates it should not. So the ingest door refuses,
 * counts, and the Map tab's fault bar says so.
 *
 * In memory, like `LocateLimiter` and `surfaceGrants`: a restart forgetting is
 * the right failure direction for a number that is about the last day, and
 * persisting it would mean a schema and a migration for something meaningless
 * a day later. Capped per person so a client stuck in a loop cannot grow it.
 */
export class RejectedFixes {
  private readonly log = new Map<string, Array<{ ts: number; reason: string }>>();

  constructor(
    private readonly windowMs = env.ingestFaultWindowSec * 1000,
    private readonly cap = 1000,
  ) {}

  /** Record one refused point. Routine refusals are dropped here, once. */
  note(person: string, reason: string, nowMs = Date.now()): void {
    if (!isIngestFault(reason)) return;
    const kept = (this.log.get(person) ?? []).filter((r) => nowMs - r.ts < this.windowMs);
    kept.push({ ts: nowMs, reason });
    this.log.set(person, kept.length > this.cap ? kept.slice(-this.cap) : kept);
  }

  /** What to put on the wire. Empty `people` means nothing was refused. */
  summary(nowMs = Date.now()): RefusalSummary {
    const people: RefusalSummary['people'] = [];
    let total = 0;
    for (const [key, rows] of this.log) {
      const kept = rows.filter((r) => nowMs - r.ts < this.windowMs);
      if (kept.length === 0) { this.log.delete(key); continue; }
      this.log.set(key, kept);
      const reasons: Record<string, number> = {};
      for (const r of kept) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
      people.push({
        key, count: kept.length, last_ms: kept[kept.length - 1]!.ts, reasons,
      });
      total += kept.length;
    }
    people.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
    return { since_ms: nowMs - this.windowMs, total, people };
  }
}

export interface RateVerdict {
  ok: boolean;
  /** Seconds to wait, for the `Retry-After` header. Always at least 1. */
  retry_after_sec: number;
  next_allowed_ms: number;
}

/**
 * The ingest route's rate limit. casa had none before the Map tab's `Ask`.
 *
 * Shaped after `LocateLimiter` deliberately — one house pattern for this, not
 * two — but it answers a different question. That one damps a human thumb;
 * this one bounds a long-lived credential whose whole job is to POST on a
 * timer. A client stuck in a retry loop can otherwise write unboundedly and
 * grow the database with nothing noticing.
 *
 * A rolling window, not a bucket that empties: the next slot is when the
 * oldest request in the window falls out of it, so a client that backs off
 * once is not punished for an hour.
 *
 * KEYED PER PRINCIPAL. During the dual-run period a retry storm on Devon's
 * phone must not be able to stop ingest for anybody else.
 */
export class IngestLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max = env.ingestMaxPerWindow,
    private readonly windowSec = env.ingestWindowSec,
  ) {}

  /** May this principal post right now? Does NOT consume the slot. */
  check(key: string, nowMs = Date.now()): RateVerdict {
    const windowMs = this.windowSec * 1000;
    const recent = (this.hits.get(key) ?? []).filter((t) => nowMs - t < windowMs);
    if (recent.length < this.max) {
      return { ok: true, retry_after_sec: 0, next_allowed_ms: nowMs };
    }
    const next = (recent[0] ?? nowMs) + windowMs;
    return {
      ok: false,
      retry_after_sec: Math.max(1, Math.ceil((next - nowMs) / 1000)),
      next_allowed_ms: next,
    };
  }

  /** Record a request that was actually served. */
  took(key: string, nowMs = Date.now()): void {
    const windowMs = this.windowSec * 1000;
    const recent = (this.hits.get(key) ?? []).filter((t) => nowMs - t < windowMs);
    recent.push(nowMs);
    this.hits.set(key, recent);
  }

  /** How much of this principal's allowance is spent. For the log. */
  usedThisWindow(key: string, nowMs = Date.now()): number {
    return (this.hits.get(key) ?? []).filter((t) => nowMs - t < this.windowSec * 1000).length;
  }
}

/** Slug for a place id: 'The Gym' → 'the-gym'. */
function slug(name: string): string {
  const s = name.normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'place';
}

/** 'the-gym' → 'The Gym'. Only ever a fallback for a deleted place. */
function prettify(id: string): string {
  return id.split('-').map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
}

/**
 * How far `tz` is ahead of UTC at a given instant, in ms.
 *
 * There is no tz library in this project and none is wanted for this. The zone
 * is America/Chicago, which observes DST, so a hardcoded −06:00 would put
 * every timeline an hour out for seven months of the year and the two
 * changeover days would be wrong in the other direction. Intl already carries
 * the rules; this reads the wall clock back out of it.
 */
function offsetMs(utcMs: number, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') p[part.type] = part.value;
  }
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour), Number(p.minute), Number(p.second)) - utcMs;
}

/**
 * The UTC millisecond range of one local calendar day.
 *
 * Two passes, because the offset has to be read at the instant we are solving
 * for: on a spring-forward day the first guess lands in the wrong offset and a
 * single pass would start the day an hour early.
 */
/** The three choices the Map tab offers. */
export const PAUSE_CHOICES = ['1h', 'morning', 'resume'] as const;
export type PauseChoice = (typeof PAUSE_CHOICES)[number];

/**
 * When a pause chosen at `nowMs` ends, or null for "until I resume".
 *
 * "Until tomorrow morning" is 07:00 house time: the NEXT 07:00, except that
 * between midnight and 04:00 it is this morning's (at 1 am nobody means 31
 * hours). DST-correct through `dayRange()`.
 */
export function pauseUntil(choice: PauseChoice, nowMs: number, tz: string): number | null {
  if (choice === '1h') return nowMs + 3_600_000;
  if (choice === 'resume') return null;
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const parts = f.formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  const hour = Number(get('hour'));
  const base = dayRange(today, tz);
  const day = hour < 4 ? base : dayRange(new Date(base.end + 12 * 3_600_000).toISOString().slice(0, 10), tz);
  /* 07:00 wall clock: the day's start plus 7 h, corrected if a DST change
     falls in between (offset at 07:00 differs from the offset at midnight). */
  const guess = day.start + 7 * 3_600_000;
  return guess - (offsetMs(guess, tz) - offsetMs(day.start, tz));
}

export function dayRange(dayISO: string, tz: string): { start: number; end: number } {
  const solve = (guess: number): number => {
    const once = guess - offsetMs(guess, tz);
    return guess - offsetMs(once, tz);
  };
  const midnight = Date.parse(`${dayISO}T00:00:00Z`);
  return { start: solve(midnight), end: solve(midnight + 86_400_000) };
}

/**
 * THE ONLY HA SERVICE FAMILY THIS MODULE MAY CALL BESIDES `device_tracker/see`.
 *
 * Hard rule 1 in docs/design/people.md says no code path may call any other
 * HA service, and the reason it exists is that a wrong arrival opens a garage
 * door. This amends it by exactly one family and writes the argument down:
 *
 *   · a `notify.mobile_app_*` push CANNOT ACTUATE ANYTHING IN THE HOUSE. It
 *     asks a phone to report its own position. There is no lock, no cover, no
 *     alarm and no switch reachable through it.
 *   · it is reachable only through an allowlist built from config/people.yaml
 *     and checked against this prefix, so neither a request body nor a
 *     mistyped config line can widen it. A request that names a service is
 *     ignored outright; the key in the URL is the only thing that selects
 *     anything.
 *
 * Signed off by Devon, 2026-11-29 ("Yes, build"), on the proposal that
 * carries this argument — docs/design/map/proposal.md §7 and plan.md §4c.
 * Do not widen it. A second family wants its own argument and its own yes.
 */
export const LOCATE_SERVICE_PREFIX = 'notify.mobile_app_';
/** The one thing that is ever sent. Not a parameter: a constant. */
export const LOCATE_MESSAGE = 'request_location_update';
/** Is this string a service this module is allowed to call? */
export const locateServiceOk = (s: unknown): s is string =>
  typeof s === 'string' && s.startsWith(LOCATE_SERVICE_PREFIX)
  && /^notify\.mobile_app_[a-z0-9_]+$/.test(s);

/**
 * The mapping, from `config/people.yaml`.
 *
 * A missing file returns an empty list rather than throwing, the same way an
 * empty upstream URL disables a surface instead of refusing to boot. A file
 * that EXISTS but is malformed does throw: that is a typo in a config someone
 * just edited, and failing the build is how they find out.
 */
export function loadPeople(path = env.peoplePath): PersonConfig[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const doc = YAML.parse(raw) as { people?: PersonConfig[] } | null;
  const people = doc?.people ?? [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [i, p] of people.entries()) {
    const where = p?.key ? `people[${i}] (${p.key})` : `people[${i}]`;
    if (!p?.key || !/^[a-z0-9_]+$/.test(p.key)) problems.push(`${where}: key must be [a-z0-9_]+`);
    else if (seen.has(p.key)) problems.push(`${where}: duplicate key`);
    else seen.add(p.key);
    if (!p?.name) problems.push(`${where}: no name`);
    if (!Array.isArray(p?.trackers) || p.trackers.length === 0) {
      problems.push(`${where}: trackers must list at least one device_tracker entity`);
    }
    if (!Array.isArray(p?.visible_to) || p.visible_to.length === 0) {
      problems.push(`${where}: visible_to must list the roles that may see this person`);
    }
    /* The allowlist is this file, so a typo in it has to fail the boot rather
       than become a service call nobody meant. Absent and null both mean
       "nothing to ask" and are fine; anything else must be a mobile_app
       notify service, spelled exactly. */
    if (p?.locate !== undefined && p.locate !== null && !locateServiceOk(p.locate)) {
      problems.push(`${where}: locate must be a ${LOCATE_SERVICE_PREFIX}* service, or null`);
    }
    /* A typo here must fail the boot, not switch nothing on quietly. The
       loader ignores unknown fields, so `collector: cassa` would otherwise
       build, deploy, and present as "the app isn't reporting". */
    if (p?.collector !== undefined && p.collector !== null
      && !(COLLECTORS as readonly string[]).includes(p.collector)) {
      problems.push(`${where}: collector must be ${COLLECTORS.join(' or ')}, or null`);
    }
  }
  if (problems.length) {
    throw new Error(`people ${path} is invalid:\n  - ${problems.join('\n  - ')}`);
  }
  return people;
}

// ----------------------------------------------------------------- store ---

interface PointRow {
  ts: number; lat: number; lon: number; accuracy: number | null;
  battery: number | null; place_id: string | null; source: string;
}
interface VisitRow {
  id: number; person: string; place_id: string | null; arrived_ms: number;
  left_ms: number | null; lat: number | null; lon: number | null; gap: number;
  last_place: string | null;
}
/** Forward-only derivation state, one per person. Loaded lazily from the DB. */
/** One row of `location_pauses`. */
interface PauseRow {
  id: number;
  person: string;
  start_ms: number;
  until_ms: number | null;
  ended_ms: number | null;
  by: string;
  ended_by: string | null;
}

interface PersonState {
  last: { ts: number; lat: number; lon: number; place: string | null } | null;
  visit: { id: number; place_id: string | null; arrived_ms: number } | null;
}

/** What a tracker state has to carry before it counts as a fix. */
interface Fix {
  lat: number;
  lon: number;
  accuracy: number | null;
  battery: number | null;
  /** The source's own timestamp, or null when it did not supply one. */
  ts: number | null;
}

/**
 * A tracker state is only a fix if it has real coordinates.
 *
 * A person entity can be driven by a router/ARP tracker rather than GPS,
 * which reports `home` / `not_home` and nothing else. Treating that as a
 * position would either plot him at 0,0 or — worse — let a presence flip
 * overwrite the real GPS fix from his phone and teleport him across town.
 */
function fixOf(s: HaState | undefined): Fix | null {
  if (!s) return null;
  if (s.state === 'unavailable' || s.state === 'unknown') return null;
  const a = s.attributes ?? {};
  // Either coordinate being absent kills the fix. The old `lat === 0 && lon === 0`
  // guard let `{latitude: null, longitude: 5}` through as 0,5 — a point in the
  // Gulf of Guinea, which would then anchor the trail and the distance-from-home.
  const lat = numOrNull(a.latitude);
  const lon = numOrNull(a.longitude);
  if (lat === null || lon === null) return null;
  if (lat === 0 && lon === 0) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const bat = numOrNull(a.battery_level);
  const stamp = Date.parse(String(s.last_updated ?? s.last_changed ?? ''));
  return {
    lat,
    lon,
    accuracy: numOrNull(a.gps_accuracy),
    battery: bat === null ? null : Math.round(bat),
    ts: Number.isFinite(stamp) ? stamp : null,
  };
}

export class People {
  /** Live-tracking windows (Find Miley): person → until ms. While one is open every fix is kept. */
  private boosts = new Map<string, number>();
  /** Keep every fix for `person` until `untilMs` (a live-tracking window). 0 or the past ends it. */
  boost(person: string, untilMs: number): void {
    if (untilMs > Date.now()) this.boosts.set(person, untilMs); else this.boosts.delete(person);
  }

  private db: Database.Database;
  private cfg: PersonConfig[];
  private byKey = new Map<string, PersonConfig>();
  /** entity_id → person key, for the state subscriber's hot path. */
  private trackerOwner = new Map<string, string>();
  private state = new Map<string, PersonState>();
  private placeCache: Place[] | null = null;
  private unsubscribe: (() => void) | null = null;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  /**
   * Who wants to know that a point landed. See `onChange()`.
   *
   * A Set rather than one slot so a self-test can listen alongside the server's
   * own subscriber without displacing it, and so `stop()` can drop them all.
   */
  private changed = new Set<(person: string) => void>();
  /** Who wants to know that a place ENTRY edge was stored. See `onEntryEdge()`. */
  private entryEdgeListeners = new Set<(person: string) => void>();
  /**
   * Live points are queued while the one-time backfill runs.
   *
   * Visit derivation is forward-only, so interleaving a fix from ten days ago
   * with one from thirty seconds ago would close today's stay with last
   * week's timestamp. Buffering the live stream for the minute or two the
   * import takes keeps a single ordered sequence through `ingest()`.
   */
  private backfilling = false;
  private queued: IngestPoint[] = [];

  /** The three locate limits. In memory; see LocateLimiter. */
  private readonly locateLimit = new LocateLimiter();

  /** Phone health's confirmations ("still there at …"); see setConfirmSource. */
  private confirmSource: ((person: string) => number | null) | null = null;

  /**
   * Where `confirmed_ms` comes from (PhoneHealth.confirmedAt). Optional: with
   * none, a held person's confirmation is their last fix only.
   */
  setConfirmSource(fn: ((person: string) => number | null) | null): void { this.confirmSource = fn; }

  private confirmedOf(key: string, held: boolean, lastTs: number | undefined): number | null {
    if (!held || lastTs === undefined) return null;
    let c: number | null = null;
    try { c = this.confirmSource?.(key) ?? null; } catch { c = null; }
    return c !== null && Number.isFinite(c) && c > lastTs ? Math.min(c, Date.now()) : null;
  }

  /**
   * Every pause, past and present, per person — mirrored from
   * `location_pauses`. Small (a handful of rows a week) and read on the
   * ingest hot path, so it lives in memory and every write refreshes it.
   */
  private pauses = new Map<string, PauseRow[]>();
  /** Told when a pause starts, changes or ends (including by expiry). */
  private pauseListeners = new Set<(person: string, paused: PauseInfo | null) => void>();
  /**
   * Last time each person's phone was HEARD FROM — any accepted fix, stored
   * or throttled, or a collector batch — epoch ms. Staleness for Home
   * Assistant is measured on this and not on the last stored point, or a
   * phone parked overnight at home would go `unknown` every night.
   */
  private contact = new Map<string, number>();
  /**
   * What `person_contact` holds for each person (the last value WRITTEN), so
   * noteContact() writes at most once per CONTACT_WRITE_MS. stop() flushes
   * the rest, so a graceful restart loses nothing and a crash at most that.
   */
  private contactSaved = new Map<string, number>();

  constructor(
    dataDir: string,
    cfg: PersonConfig[],
    private readonly ha: HaClient,
    private readonly log: (m: string) => void = () => {},
  ) {
    this.cfg = cfg;
    for (const p of cfg) {
      this.byKey.set(p.key, p);
      for (const t of p.trackers) this.trackerOwner.set(t, p.key);
    }
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS location_points (
        id        INTEGER PRIMARY KEY,
        person    TEXT    NOT NULL,
        ts        INTEGER NOT NULL,
        lat       REAL    NOT NULL,
        lon       REAL    NOT NULL,
        accuracy  REAL,
        speed     REAL,
        course    REAL,
        battery   INTEGER,
        place_id  TEXT,
        source    TEXT    NOT NULL,
        -- WHAT WOKE THE PHONE for this fix: 'burst', 'slc', 'place', or NULL.
        -- Diagnostic only. Nothing reads it to decide anything -- not
        -- shouldStore, not place resolution, not the visit machine, not the
        -- timeline. See the migration below and src/collector.ts.
        trigger   TEXT,
        -- Which burst captured this fix: its start, epoch SECONDS, or NULL.
        -- Joins to collector_events.burst. Diagnostic only, like trigger.
        burst     INTEGER,
        UNIQUE(person, ts, source)
      );
      CREATE INDEX IF NOT EXISTS location_points_person_ts ON location_points(person, ts DESC);

      CREATE TABLE IF NOT EXISTS place_visits (
        id         INTEGER PRIMARY KEY,
        person     TEXT    NOT NULL,
        place_id   TEXT,
        arrived_ms INTEGER NOT NULL,
        left_ms    INTEGER,
        lat        REAL,
        lon        REAL,
        source     TEXT    NOT NULL,
        -- 1 when this row is an interval nothing was reported for, rather than
        -- an observed stay. See VISIT_GAP_MS.
        gap        INTEGER NOT NULL DEFAULT 0,
        -- On a gap row: the place the person was last SEEN at before the
        -- silence. Not a claim about the interval -- place_id stays NULL
        -- there -- but it is the only thing we know about it, and losing it
        -- turned ten nights at home into ten nights of "away".
        last_place TEXT
      );
      CREATE INDEX IF NOT EXISTS place_visits_person_arrived ON place_visits(person, arrived_ms DESC);

      CREATE TABLE IF NOT EXISTS places (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        lat        REAL NOT NULL,
        lon        REAL NOT NULL,
        radius_m   REAL NOT NULL,
        icon       TEXT,
        ha_zone    TEXT,
        created_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS people_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);

      -- WHY A BURST DID OR DID NOT START, AND WHY IT ENDED (2026-11-30).
      -- One row per decision the iOS collector reports: burst_start,
      -- burst_refused (reason = which guard said no), burst_end (reason =
      -- stationary / motion_stationary / cap / arrived / stalled_out / ...),
      -- burst_error, burst_diag (iOS 18's own flags), burst_paused/resumed,
      -- edge (place/departure geofence), departure_armed/unarmed,
      -- location_error. DIAGNOSTIC ONLY: nothing reads this to decide
      -- anything. No wifi SSID, BSSID or hash has a column here, by design;
      -- an unknown field is named in unknown_keys instead.
      CREATE TABLE IF NOT EXISTS collector_events (
        id            INTEGER PRIMARY KEY,
        person        TEXT    NOT NULL,
        -- the credential subject (device:<id>), never a body field
        device        TEXT,
        -- the phone's own event id; with person, makes a replay free
        event_id      TEXT    NOT NULL,
        -- phone clock, epoch ms
        ts            INTEGER NOT NULL,
        -- server clock, epoch ms: the one clock that is not a client's
        received_ms   INTEGER NOT NULL,
        kind          TEXT    NOT NULL,
        reason        TEXT,
        -- the burst's start, epoch SECONDS (= location_points.burst)
        burst         INTEGER,
        speed         REAL,
        accuracy      REAL,
        lat           REAL,
        lon           REAL,
        radius        REAL,
        place         TEXT,
        motion        TEXT,
        motion_access TEXT,
        age_sec       INTEGER,
        -- comma-joined names of fields this server does not read
        unknown_keys  TEXT,
        UNIQUE(person, event_id)
      );
      CREATE INDEX IF NOT EXISTS collector_events_person_ts ON collector_events(person, ts);
      -- lastContact()'s cold start asks for the newest received_ms.
      CREATE INDEX IF NOT EXISTS collector_events_person_received ON collector_events(person, received_ms);

      -- PAUSE SHARING (2026-12-03). One row per pause, kept after it ends:
      -- a phone that was offline during a pause uploads its backlog later,
      -- and a fix TAKEN during a pause is refused whenever it arrives. A
      -- pause ends at ended_ms (resumed) or at until_ms (expired), whichever
      -- is first; both NULL means "until I resume" and still running.
      CREATE TABLE IF NOT EXISTS location_pauses (
        id        INTEGER PRIMARY KEY,
        person    TEXT    NOT NULL,
        start_ms  INTEGER NOT NULL,
        until_ms  INTEGER,
        ended_ms  INTEGER,
        by        TEXT    NOT NULL,
        ended_by  TEXT
      );
      CREATE INDEX IF NOT EXISTS location_pauses_person ON location_pauses(person, start_ms);

      -- LAST CONTACT (2026-12-04 incident). When each person's phone was
      -- last heard from, SERVER clock, epoch ms: what People.contact holds in
      -- memory, written by noteContact() at most once a minute and on stop().
      -- A restart reads it back, so a deploy can never make a phone that is
      -- quietly sitting in a held place look silent. Not written while paused.
      CREATE TABLE IF NOT EXISTS person_contact (
        person TEXT    PRIMARY KEY,
        ms     INTEGER NOT NULL
      );
    `);
    this.loadPauses();
    // The schema is unreleased, but a dev database from an earlier run of this
    // branch already exists on CT117 and an INSERT naming a missing column
    // fails at runtime rather than at boot. Cheaper to add it than to debug it.
    const cols = this.db.prepare('PRAGMA table_info(place_visits)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'gap')) {
      this.db.exec('ALTER TABLE place_visits ADD COLUMN gap INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some((c) => c.name === 'last_place')) {
      this.db.exec('ALTER TABLE place_visits ADD COLUMN last_place TEXT');
    }
    /*
     * AND THE TRIGGER COLUMN, added 2026-11-30 so a commute is diagnosable
     * from one query instead of from gap arithmetic over the holes.
     *
     * ADD COLUMN AND NOTHING ELSE. The live database on CT117 holds real
     * history across four sources, and this is a column for a diagnostic: the
     * four people tables are not cleared, the visit machine does not re-run,
     * `UNIQUE(person, ts, source)` is untouched, and every existing row keeps
     * its NULL. SQLite's ADD COLUMN is a metadata-only change, so it does not
     * rewrite the table either.
     *
     * Guarded on PRAGMA rather than on a try/catch: a swallowed exception here
     * would hide a real failure and leave every INSERT below naming a column
     * that does not exist. `trigger` is a SQLite keyword but is accepted
     * unquoted as a column name in all three statements this file uses it in,
     * which is asserted by the migration test.
     */
    const pointCols = this.db.prepare('PRAGMA table_info(location_points)')
      .all() as Array<{ name: string }>;
    if (!pointCols.some((c) => c.name === 'trigger')) {
      this.db.exec('ALTER TABLE location_points ADD COLUMN trigger TEXT');
    }
    /*
     * THE BURST COLUMN (drive-detection, 2026-11-30). Same shape as the
     * trigger migration above, for the same reasons: ADD COLUMN only, metadata
     * only, every existing row keeps NULL, the UNIQUE is untouched, and it is
     * guarded on PRAGMA rather than on a swallowed exception. The
     * `collector_events` table needs no migration: CREATE TABLE IF NOT EXISTS
     * above is the whole of it on a live database.
     */
    if (!pointCols.some((c) => c.name === 'burst')) {
      this.db.exec('ALTER TABLE location_points ADD COLUMN burst INTEGER');
    }
  }

  // ------------------------------------------------------------ lifecycle ---

  start(): void {
    /*
     * Decide about the backfill BEFORE anything is offered.
     *
     * The first version set `backfilling` inside backfill() itself, which runs
     * a tick later — so the priming fix below and the first live state change
     * went in at today's timestamp, and every one of the ten backfilled days
     * then arrived "out of order" and derived no visits at all. The import
     * would have looked like it worked (35k points) and the timeline would
     * have been empty, which is the whole feature.
     */
    this.backfilling = this.backfillPending();

    // Subscribe before the backfill so nothing live is lost while it runs;
    // offer() queues instead of ingesting until the import is finished.
    this.unsubscribe = this.ha.onState((s) => this.onTrackerState(s));

    this.purge();
    // Daily is plenty — retention is a housekeeping job, not a guarantee.
    // unref() so a shutdown is not held open by it, same as ha.ts.
    const t = setInterval(() => this.purge(), 86_400_000);
    t.unref?.();
    this.timers.push(t);
    // Auto-resume. Enforcement does not wait for this — `pauseOf()` honours
    // `until_ms` to the millisecond — it only tells the listeners (Home
    // Assistant, the audit log) that the pause is over.
    this.expirePauses();
    const e = setInterval(() => this.expirePauses(), 15_000);
    e.unref?.();
    this.timers.push(e);

    void this.begin();
  }

  /**
   * Everything that needs Home Assistant's state cache — once it exists.
   *
   * `ha.start()` only OPENS a websocket. The cache is filled by the
   * `get_states` reply a few hundred milliseconds later, so seeding places
   * from `zone.*` synchronously in start() read an empty map on a cold boot.
   * That is not theoretical: the first deploy logged "seeded 0 place(s)", and
   * with no Home to resolve against, all 569 backfilled points landed as one
   * undifferentiated away stretch per person — ten days of history with no
   * arrivals, no departures and nowhere named. The import had already marked
   * itself done, so it would never have repaired itself either.
   *
   * Seeding is also why this has to happen BEFORE the import rather than
   * beside it: every imported point resolves against the place list as it
   * stands at that moment.
   */
  private async begin(): Promise<void> {
    await this.primed();
    this.seedPlaces();
    this.alignHomeRadius();

    // Prime from the cache HA handed us at connect. Without this, a person
    // whose phone happens not to move for an hour after a restart has no
    // position at all and the map opens empty.
    for (const p of this.cfg) {
      const winner = this.winningTracker(p);
      if (!winner) continue;
      const fix = fixOf(this.ha.states.get(winner));
      if (fix) this.offer(this.fixToPoint(p.key, winner, fix));
    }

    await this.backfill();
  }

  /**
   * Resolve once HA's state cache has anything in it, or give up quietly.
   *
   * Giving up still runs the rest: a casa that starts while HA is down must
   * come up with an empty map and heal when HA returns, not refuse to start.
   * The seed marker is only written when seeding actually ran, so a later
   * restart with HA up will seed then.
   */
  private primed(timeoutMs = 60_000): Promise<void> {
    if (this.ha.states.size > 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const started = Date.now();
      const tick = setInterval(() => {
        if (this.ha.states.size > 0 || Date.now() - started > timeoutMs) {
          clearInterval(tick);
          if (this.ha.states.size === 0) {
            this.log('people: HA state cache still empty — starting with no places seeded');
          }
          resolve();
        }
      }, 250);
      tick.unref?.();
    });
  }

  stop(): void {
    this.flushContact();
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.changed.clear();
    this.pauseListeners.clear();
  }

  /**
   * Call me when a point is STORED, with whose it was.
   *
   * The one reason this exists: a `casa:ios` point never passes through Home
   * Assistant, so it produces no state event and nothing downstream has any way
   * to know it happened. An open Map tab was finding out on its 20-second poll.
   * See src/nudge.ts for what the server does with this and for why widening
   * the member role's `allow_domains` was the wrong fix.
   *
   * SOURCE-BLIND ON PURPOSE. It fires for the Home-Assistant-sourced path too,
   * even though that path already generates a `person.*` frame for most roles —
   * because `device_tracker.*` is NOT visible to `member`, so the dog's dot was
   * in exactly the same position as the collector's. One signal for the one
   * fact ("this person's trail moved"), rather than three code paths deciding
   * separately who gets told.
   *
   * It is a notification and not data: it carries a key, never a position, so a
   * listener cannot accidentally become a second, unfiltered read path.
   *
   * Returns its own unsubscribe, like `ha.onState`.
   */
  onChange(fn: (person: string) => void): () => void {
    this.changed.add(fn);
    return () => { this.changed.delete(fn); };
  }

  /**
   * A collector ENTRY edge for a saved place was stored. Place alerts listen,
   * because the edge can reach casa before any fix inside does (an entry
   * edge's batch may carry no point at all). A key, never a position, like
   * `onChange`. A throwing listener never costs the stored row.
   */
  onEntryEdge(fn: (person: string) => void): () => void {
    this.entryEdgeListeners.add(fn);
    return () => { this.entryEdgeListeners.delete(fn); };
  }

  /** Fire the listeners. A throwing listener must NEVER cost a stored point —
   *  ingest() has already committed by the time this runs, and the whole reason
   *  the collector has a server-side door is that points are the payload. */
  private announce(person: string): void {
    /*
     * SILENT DURING THE ONE-TIME IMPORT. The backfill walks ten days of
     * recorder rows through ingest() in a tight loop; announcing each one would
     * tell an open tab to re-read the map for the whole of a boot. The live
     * points held behind it are NOT suppressed — `drainQueue()` clears this
     * flag before it replays them, so they announce as the live fixes they are.
     */
    if (this.backfilling) return;
    for (const fn of this.changed) {
      try { fn(person); } catch { /* a diagnostic listener, not the write path */ }
    }
  }

  list(): PersonConfig[] {
    return this.cfg;
  }

  visibleTo(role: string): PersonConfig[] {
    return this.cfg.filter((p) => p.visible_to.includes(role));
  }

  // -------------------------------------------------------------- pausing ---

  private loadPauses(): void {
    const rows = this.db.prepare(
      'SELECT id,person,start_ms,until_ms,ended_ms,by,ended_by FROM location_pauses ORDER BY start_ms ASC',
    ).all() as PauseRow[];
    this.pauses = new Map();
    for (const r of rows) {
      const list = this.pauses.get(r.person) ?? [];
      list.push(r);
      this.pauses.set(r.person, list);
    }
  }

  /** When a pause row stops covering fixes: resumed, or expired, or never. */
  private static pauseEnd(r: PauseRow): number {
    const ends = [r.ended_ms, r.until_ms].filter((x): x is number => x !== null);
    return ends.length ? Math.min(...ends) : Infinity;
  }

  /** The active pause for this person, honouring expiry, or null. */
  pauseOf(person: string, nowMs = Date.now()): PauseInfo | null {
    for (const r of this.pauses.get(person) ?? []) {
      if (r.start_ms <= nowMs && nowMs < People.pauseEnd(r)) {
        return { since_ms: r.start_ms, until_ms: r.until_ms, by: r.by };
      }
    }
    return null;
  }

  /**
   * True while this person has paused sharing, honouring expiry.
   * The name other modules duck-type against (smart alerts): keep it.
   */
  isPaused(person: string, nowMs = Date.now()): boolean {
    return this.pauseOf(person, nowMs) !== null;
  }

  /**
   * Every pause that overlaps [fromMs, toMs), clipped to it, oldest first.
   * For read-side aggregates (the Map's weekly recap and streaks) that must
   * leave a paused stretch out rather than bridge it.
   */
  pauseWindows(person: string, fromMs: number, toMs: number): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (const r of this.pauses.get(person) ?? []) {
      const a = Math.max(fromMs, r.start_ms);
      const b = Math.min(toMs, People.pauseEnd(r));
      if (b > a) out.push([a, b]);
    }
    return out.sort((x, y) => x[0] - y[0]);
  }

  /** Was a fix taken at `ts` inside any pause, current or past? */
  private pausedAt(person: string, ts: number): boolean {
    return (this.pauses.get(person) ?? []).some((r) => r.start_ms <= ts && ts < People.pauseEnd(r));
  }

  /** When the most recent FINISHED pause ended, or -Infinity. */
  private lastPauseEnd(person: string, nowMs = Date.now()): number {
    let end = -Infinity;
    for (const r of this.pauses.get(person) ?? []) {
      const e = People.pauseEnd(r);
      if (e <= nowMs && e > end) end = e;
    }
    return end;
  }

  /**
   * Start a pause (or change the end of the running one). `untilMs` null is
   * "until I resume". Persisted before anyone is told, so a restart keeps it.
   * Throws on an unknown person or an end that is not in the future: the
   * route checks both first, so a throw here is a bug, and it surfaces.
   */
  pause(person: string, untilMs: number | null, by: string, nowMs = Date.now()): PauseInfo {
    if (!this.byKey.has(person)) throw new Error(`unknown person: ${person}`);
    if (untilMs !== null && !(untilMs > nowMs)) throw new Error('pause end must be in the future');
    const active = (this.pauses.get(person) ?? []).find((r) => r.start_ms <= nowMs && nowMs < People.pauseEnd(r));
    if (active) {
      this.db.prepare('UPDATE location_pauses SET until_ms=?, by=? WHERE id=?').run(untilMs, by, active.id);
    } else {
      this.db.prepare('INSERT INTO location_pauses (person,start_ms,until_ms,by) VALUES (?,?,?,?)')
        .run(person, nowMs, untilMs, by);
    }
    this.loadPauses();
    const info = this.pauseOf(person, nowMs)!;
    this.tellPause(person, info);
    return info;
  }

  /** End the running pause. False when there was none to end. */
  resume(person: string, by: string, nowMs = Date.now()): boolean {
    const active = (this.pauses.get(person) ?? []).find((r) => r.start_ms <= nowMs && nowMs < People.pauseEnd(r));
    if (!active) return false;
    this.db.prepare('UPDATE location_pauses SET ended_ms=?, ended_by=? WHERE id=?').run(nowMs, by, active.id);
    this.loadPauses();
    this.tellPause(person, null);
    return true;
  }

  /**
   * Close every pause whose `until_ms` has passed, and tell the listeners.
   * Returns who auto-resumed. Enforcement never depended on this having run.
   */
  expirePauses(nowMs = Date.now()): string[] {
    const due = this.db.prepare(
      'SELECT id,person,until_ms FROM location_pauses WHERE ended_ms IS NULL AND until_ms IS NOT NULL AND until_ms<=?',
    ).all(nowMs) as Array<{ id: number; person: string; until_ms: number }>;
    if (!due.length) return [];
    const upd = this.db.prepare("UPDATE location_pauses SET ended_ms=?, ended_by='expired' WHERE id=?");
    for (const d of due) upd.run(d.until_ms, d.id);
    this.loadPauses();
    const who = [...new Set(due.map((d) => d.person))].filter((k) => !this.isPaused(k, nowMs));
    for (const k of who) this.tellPause(k, null, true);
    return who;
  }

  /**
   * Told on every pause change: `paused` null means sharing is back on.
   * `expired` is true when the pause ran out by itself rather than being
   * resumed by someone (the audit line says so).
   */
  onPause(fn: (person: string, paused: PauseInfo | null, expired: boolean) => void): () => void {
    const wrapped = fn as (person: string, paused: PauseInfo | null) => void;
    this.pauseListeners.add(wrapped);
    return () => { this.pauseListeners.delete(wrapped); };
  }

  private tellPause(person: string, info: PauseInfo | null, expired = false): void {
    for (const fn of this.pauseListeners) {
      try { (fn as (p: string, i: PauseInfo | null, e: boolean) => void)(person, info, expired); } catch (e) {
        this.log(`people: pause listener failed: ${(e as Error).message}`);
      }
    }
    /* NOT announce(): that is "a point landed", and place alerts and drive
       summaries listen to it. server.ts nudges open maps from onPause. */
  }

  // -------------------------------------------------------------- contact ---

  /** The phone was heard from at `ms` (server clock). Ignored while paused. */
  noteContact(person: string, ms = Date.now()): void {
    if (!this.byKey.has(person) || this.isPaused(person)) return;
    const prev = this.lastContact(person);
    if (prev !== null && ms <= prev) return;
    this.contact.set(person, ms);
    /* Persisted, throttled: one row write per person per minute at most. The
       fuses it feeds are 60 min and 12 h, so a minute lost to a crash is
       nothing; a graceful stop() writes the exact value. */
    const saved = this.contactSaved.get(person);
    if (saved === undefined || ms - saved >= CONTACT_WRITE_MS) this.saveContact(person, ms);
  }

  private saveContact(person: string, ms: number): void {
    this.db.prepare(
      'INSERT INTO person_contact (person, ms) VALUES (?, ?) ON CONFLICT(person) DO UPDATE SET ms=excluded.ms WHERE excluded.ms > ms',
    ).run(person, ms);
    this.contactSaved.set(person, ms);
  }

  /** Write every contact newer than what person_contact holds (stop()). */
  private flushContact(): void {
    if (!this.db.open) return;
    for (const [person, ms] of this.contact) {
      const saved = this.contactSaved.get(person);
      if (saved === undefined || ms > saved) this.saveContact(person, ms);
    }
  }

  /**
   * Last contact from Casa's own collector, epoch ms. HA-sourced fixes never
   * count (see ingest()).
   *
   * COLD START (2026-12-04 11:35Z: a deploy restart made casa_devon
   * `unavailable` while he sat at home, and HA's person went `unknown` at the
   * departure, so the leave automations never fired). The in-memory value
   * died with the old process; take the newest of
   *  - `person_contact`: what the old process last persisted (the real thing);
   *  - the newest stored casa:* fix;
   *  - the newest collector event's `received_ms`: stored on the same uploads
   *    that call noteContact(), server clock, not stored while paused. This
   *    covers the first boot after the table was added, and a crash.
   * All three are capped at now (+ tolerance for a phone clock), so a future
   * timestamp can never keep a silent phone alive.
   */
  lastContact(person: string): number | null {
    const known = this.contact.get(person);
    if (known !== undefined) return known;
    if (!this.byKey.has(person)) return null;
    const now = Date.now();
    const c = this.db.prepare('SELECT ms FROM person_contact WHERE person=? AND ms<=?')
      .get(person, now) as { ms: number } | undefined;
    const p = this.db.prepare(
      "SELECT ts FROM location_points WHERE person=? AND source LIKE 'casa:%' AND ts<=? ORDER BY ts DESC LIMIT 1",
    ).get(person, now + FUTURE_TOLERANCE_MS) as { ts: number } | undefined;
    const e = this.db.prepare(
      'SELECT MAX(received_ms) AS ms FROM collector_events WHERE person=? AND received_ms<=?',
    ).get(person, now) as { ms: number | null } | undefined;
    const ms = Math.max(c?.ms ?? -Infinity, p?.ts ?? -Infinity, e?.ms ?? -Infinity);
    if (!Number.isFinite(ms)) return null;
    this.contact.set(person, ms);
    if (c) this.contactSaved.set(person, c.ms);
    return ms;
  }

  /**
   * The newest stored fix and the visit machine's place, for the Home
   * Assistant publisher. Null for a person with no fix. Says nothing about
   * pausing or staleness — the publisher decides those.
   */
  presence(person: string, source?: string): Presence | null {
    if (!this.byKey.has(person)) return null;
    const last = this.db.prepare(
      `SELECT ts,lat,lon,accuracy,speed,course,battery,source,place_id FROM location_points
        WHERE person=? AND ts<=? ${source ? 'AND source=?' : ''} ORDER BY ts DESC LIMIT 1`,
    ).get(...[person, Date.now() + FUTURE_TOLERANCE_MS, ...(source ? [source] : [])]) as {
      ts: number; lat: number; lon: number; accuracy: number | null; speed: number | null;
      course: number | null; battery: number | null; source: string; place_id: string | null;
    } | undefined;
    if (!last) return null;
    const visit = this.db.prepare(
      'SELECT place_id,gap,arrived_ms FROM place_visits WHERE person=? AND left_ms IS NULL ORDER BY arrived_ms DESC LIMIT 1',
    ).get(person) as { place_id: string | null; gap: number; arrived_ms: number } | undefined;
    /*
     * Filtered to one source (the HA publisher asks for `casa:ios` only), the
     * open visit is that source's answer only if the fix was taken INSIDE it.
     * A visit opened after the fix was opened by another source (HA's
     * companion app), and echoing it would make Casa's tracker a copy of HA's.
     * Then the fix's own resolved place is the honest answer, and the visit's
     * gap flag is not this fix's either.
     */
    const visitIsOurs = !!visit && (!source || last.ts >= visit.arrived_ms);
    const placeId = visitIsOurs ? visit!.place_id : source ? last.place_id : null;
    const gap = visitIsOurs ? !!visit!.gap : false;
    const home = this.homePlace();
    const heldBy = gap ? null
      : placeId !== null && !this.exitedSince(person, placeId, last.ts) ? 'place'
        : this.armedAtFix(person, last, source) ? 'departure' : null;
    return {
      fix_ts: last.ts, lat: last.lat, lon: last.lon, accuracy: last.accuracy,
      speed: last.speed, course: last.course, battery: last.battery, source: last.source,
      place_id: placeId,
      place_name: placeId === null ? null : this.placeName(placeId),
      home: placeId !== null && home !== null && placeId === home.id,
      gap,
      held: heldBy !== null,
      held_by: heldBy,
    };
  }

  /**
   * Is the phone's departure geofence still vouching for `last`?
   *
   * All of these, from the database alone (so a restart changes nothing):
   *  - the newest `departure_armed` (phone clock, then id) has a sane anchor:
   *    lat/lon, 0 < radius <= DEPARTURE_RADIUS_MAX, anchor accuracy known and
   *    <= DEPARTURE_ANCHOR_ACCURACY_MAX, and is not stamped in the future;
   *  - the last fix is the same stop: inside that circle, its own accuracy
   *    known and no wider than the circle (or the anchor bound), not moving;
   *  - every fix of this source taken since the arm is inside the circle and
   *    not moving (a moving fix ends the stop even before an edge arrives);
   *  - nothing since the arm that ends it (DEPARTURE_CLEARS_SQL);
   *  - no pause since the arm: events are not stored while paused, so an
   *    exit during a pause would be invisible. A new arm is needed after.
   * Bounded like the saved-place hold: judge() still applies heldSec to the
   * last contact, so genuine silence past 12 h goes unavailable.
   */
  private armedCircle(
    person: string,
    last: { ts: number; lat: number; lon: number; accuracy: number | null; speed: number | null },
    source: string | undefined,
  ): { lat: number; lon: number; radius: number } | null {
    const now = Date.now();
    const arm = this.db.prepare(
      `SELECT id,ts,received_ms,lat,lon,radius,accuracy FROM collector_events
        WHERE person=? AND kind='departure_armed' AND ts<=? AND received_ms<=?
        ORDER BY ts DESC, id DESC LIMIT 1`,
    ).get(person, now + FUTURE_TOLERANCE_MS, now) as {
      id: number; ts: number; received_ms: number; lat: number | null; lon: number | null;
      radius: number | null; accuracy: number | null;
    } | undefined;
    if (!arm) return null;
    const fin = (x: number | null): x is number => typeof x === 'number' && Number.isFinite(x);
    if (!fin(arm.lat) || !fin(arm.lon) || !fin(arm.radius) || arm.radius <= 0
      || arm.radius > DEPARTURE_RADIUS_MAX) return null;
    if (!fin(arm.accuracy) || arm.accuracy < 0 || arm.accuracy > DEPARTURE_ANCHOR_ACCURACY_MAX) return null;
    const radius = arm.radius;
    const resting = (f: { lat: number; lon: number; speed: number | null }): boolean =>
      haversineM(f.lat, f.lon, arm.lat!, arm.lon!) <= radius
      && !(fin(f.speed) && f.speed > DEPARTURE_STILL_MPS);
    // Never act on bad data: a fix that cannot tell inside from outside is not a hold.
    if (!fin(last.accuracy) || last.accuracy < 0
      || last.accuracy > Math.min(radius, DEPARTURE_ANCHOR_ACCURACY_MAX)) return null;
    if (!resting(last)) return null;
    const since = this.db.prepare(
      `SELECT lat,lon,speed FROM location_points WHERE person=? AND ts>? ${source ? 'AND source=?' : ''}`,
    ).all(...[person, arm.ts, ...(source ? [source] : [])]) as Array<{ lat: number; lon: number; speed: number | null }>;
    if (!since.every(resting)) return null;
    const cleared = this.db.prepare(
      `SELECT 1 FROM collector_events WHERE person=? AND (ts>? OR (ts=? AND id>?))
         AND ${DEPARTURE_CLEARS_SQL} LIMIT 1`,
    ).get(person, arm.ts, arm.ts, arm.id);
    if (cleared) return null;
    // From the arm on: before it, the arm's own fresh anchor fix (the phone
    // only anchors at a fix <= 5 min old) and the distance check above are
    // what tie it to this stop.
    const from = Math.min(arm.ts, arm.received_ms);
    return this.pauseWindows(person, from, now).length === 0 && !this.isPaused(person, now)
      ? { lat: arm.lat, lon: arm.lon, radius } : null;
  }

  private armedAtFix(person: string, last: Parameters<People['armedCircle']>[1], source: string | undefined): boolean {
    return this.armedCircle(person, last, source) !== null;
  }

  /** Start of the unbroken run of resting fixes inside the armed circle that ends at `last`. */
  private restingSince(person: string, last: { ts: number; lat: number; lon: number; accuracy: number | null; speed: number | null }): number | null {
    const c = this.armedCircle(person, last, undefined);
    if (!c) return null;
    const rows = this.db.prepare(
      'SELECT ts,lat,lon,speed FROM location_points WHERE person=? AND ts<=? ORDER BY ts DESC LIMIT 500',
    ).all(person, last.ts) as Array<{ ts: number; lat: number; lon: number; speed: number | null }>;
    let since: number | null = null;
    for (const r of rows) {
      if (haversineM(r.lat, r.lon, c.lat, c.lon) > c.radius || (typeof r.speed === 'number' && r.speed > DEPARTURE_STILL_MPS)) break;
      since = r.ts;
    }
    return since;
  }

  /**
   * Did the collector report leaving `placeId` after `sinceMs`? A region EXIT
   * edge arrives in the same batch as (or ahead of) the fix that confirms it;
   * until that fix lands, the exit alone is enough to stop holding the place.
   */
  exitedSince(person: string, placeId: string, sinceMs: number): boolean {
    return !!this.db.prepare(
      `SELECT 1 FROM collector_events WHERE person=? AND kind='edge' AND ts>?
         AND reason IN (${EXIT_EDGES.map(() => '?').join(',')}) AND (place IS NULL OR place=?) LIMIT 1`,
    ).get(person, sinceMs, ...EXIT_EDGES, placeId);
  }

  // ----------------------------------------------------------- home drift ---

  /**
   * Casa's Home against Home Assistant's `zone.home`.
   *
   * Devon's decision (2026-12-03): HA's 100 m is THE home radius. Casa
   * adopts it once (`alignHomeRadius`) and from then on only REPORTS drift —
   * it never writes HA's zone, and never silently re-fixes its own place.
   */
  homeDrift(): HomeDrift {
    const home = this.homePlace();
    const z = this.ha.states.get('zone.home');
    const zr = Number(z?.attributes?.radius);
    const zlat = Number(z?.attributes?.latitude);
    const zlon = Number(z?.attributes?.longitude);
    const zOk = z !== undefined && Number.isFinite(zr) && Number.isFinite(zlat) && Number.isFinite(zlon);
    if (!home || !zOk) {
      return {
        ok: false,
        reason: !home ? 'casa has no Home place' : 'zone.home is not visible from Home Assistant',
        casa_radius_m: home?.radius_m ?? null, ha_radius_m: zOk ? zr : null, centre_m: null,
      };
    }
    const centre = Math.round(haversineM(home.lat, home.lon, zlat, zlon));
    const ok = centre <= 10 && Math.abs(home.radius_m - zr) <= 1;
    return {
      ok,
      reason: ok ? null : homeDriftReason(home.radius_m, zr, centre),
      casa_radius_m: home.radius_m, ha_radius_m: zr, centre_m: centre,
    };
  }

  /**
   * ONE-TIME: give Casa's Home the radius of HA's `zone.home` (Devon,
   * 2026-12-03: HA's 100 m is the single value). Marked done in people_meta
   * so a later deliberate edit is never undone; drift after that is only
   * reported, by `homeDrift()`.
   */
  private alignHomeRadius(): void {
    if (this.meta('home_radius_from_ha')) return;
    const home = this.homePlace();
    const zr = Number(this.ha.states.get('zone.home')?.attributes?.radius);
    if (!home || !Number.isFinite(zr) || zr <= 0) return;
    if (home.radius_m !== zr) {
      this.db.prepare('UPDATE places SET radius_m=?, updated_ms=? WHERE id=?').run(zr, Date.now(), home.id);
      this.placeCache = null;
      this.log(`people: Home radius ${home.radius_m} m -> ${zr} m (zone.home is the single home radius)`);
    }
    this.setMeta('home_radius_from_ha', new Date().toISOString());
  }

  // ------------------------------------------------------------ meta/keys ---

  private meta(k: string): string | null {
    const row = this.db.prepare('SELECT v FROM people_meta WHERE k = ?').get(k) as
      { v: string } | undefined;
    return row?.v ?? null;
  }

  private setMeta(k: string, v: string): void {
    this.db.prepare('INSERT INTO people_meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
      .run(k, v);
  }

  // --------------------------------------------------------------- places ---

  places(): Place[] {
    if (!this.placeCache) {
      this.placeCache = this.db
        .prepare('SELECT id,name,lat,lon,radius_m,icon,ha_zone FROM places ORDER BY radius_m ASC, id ASC')
        .all() as Place[];
    }
    return this.placeCache;
  }

  /**
   * What src/place-alerts.ts needs to judge one person, READ-ONLY.
   *
   * The open visit (where the visit machine currently has them, already
   * through hysteresis and the dwell fold), their newest forward fix, and a
   * plausibility verdict on the fix that OPENED the visit, judged against the
   * fix before it with the same `implausibleFix()` the collector route uses —
   * the HA-sourced path never went through that door, so it is applied here
   * too. Null while the one-time backfill runs (ten days of history going
   * through ingest() is not news) and for a person with no fixes at all.
   *
   * Never coordinates: nothing downstream of this may put a position in a push.
   */
  alertView(person: string): {
    place_id: string | null; place_name: string | null; arrived_ms: number;
    last_fix_ms: number; implausible: string | null;
  } | null {
    if (this.backfilling || !this.byKey.has(person)) return null;
    const st = this.stateOf(person);
    if (!st.visit || !st.last) return null;
    const v = st.visit;
    const open = this.db.prepare(
      'SELECT ts,lat,lon,accuracy FROM location_points WHERE person=? AND ts>=? ORDER BY ts ASC LIMIT 1',
    ).get(person, v.arrived_ms) as { ts: number; lat: number; lon: number; accuracy: number | null } | undefined;
    const before = open ? this.db.prepare(
      'SELECT ts,lat,lon FROM location_points WHERE person=? AND ts<? ORDER BY ts DESC LIMIT 1',
    ).get(person, open.ts) as { ts: number; lat: number; lon: number } | undefined : undefined;
    return {
      place_id: v.place_id,
      place_name: v.place_id === null ? null : this.placeName(v.place_id),
      arrived_ms: v.arrived_ms,
      last_fix_ms: st.last.ts,
      implausible: open ? implausibleFix(before ?? null, open) : 'no_opening_fix',
    };
  }

  /**
   * The newest collector ENTRY edge that carries a fix, for place-alerts'
   * early arrival (src/place-alerts.ts `earlyArrival()`), READ-ONLY.
   *
   * The edge's place, its time (phone clock), the fix's accuracy and how far
   * INSIDE the place's radius that fix sits (`depth_m`, negative outside), and
   * whether an exit from that place was reported after it. Null when there is
   * none, or its place is no longer saved. Never coordinates.
   */
  entryEdge(person: string): {
    place_id: string; place_name: string; ts: number; accuracy: number | null; depth_m: number; exited: boolean;
  } | null {
    if (this.backfilling || !this.byKey.has(person)) return null;
    const r = this.db.prepare(
      `SELECT ts,place,lat,lon,accuracy FROM collector_events WHERE person=? AND kind='edge'
         AND reason IN (${ENTRY_EDGES.map(() => '?').join(',')}) AND place IS NOT NULL
         AND lat IS NOT NULL AND lon IS NOT NULL AND ts<=? ORDER BY ts DESC, id DESC LIMIT 1`,
    ).get(person, ...ENTRY_EDGES, Date.now() + FUTURE_TOLERANCE_MS) as
      { ts: number; place: string; lat: number; lon: number; accuracy: number | null } | undefined;
    if (!r) return null;
    const place = this.places().find((q) => q.id === r.place);
    if (!place) return null;
    return {
      place_id: place.id, place_name: place.name, ts: r.ts, accuracy: r.accuracy,
      depth_m: place.radius_m - haversineM(r.lat, r.lon, place.lat, place.lon),
      exited: this.exitedSince(person, place.id, r.ts),
    };
  }

  /**
   * The fixes behind the OPEN visit, for place-alerts' early arrival
   * (src/place-alerts.ts `earlyArrival()`), READ-ONLY.
   *
   * Only for a visit at a named place. Per fix: time, reported accuracy and
   * speed, and how far INSIDE the place's radius it sits (`depth_m`, negative
   * when outside). Plus whether the collector has reported an exit from that
   * place since the visit opened. Never coordinates — depth is a distance to
   * a boundary, not a position.
   */
  arrivalEvidence(person: string): {
    place_id: string; arrived_ms: number; exited: boolean;
    fixes: Array<{ ts: number; accuracy: number | null; speed: number | null; depth_m: number }>;
  } | null {
    if (this.backfilling || !this.byKey.has(person)) return null;
    const v = this.stateOf(person).visit;
    if (!v || v.place_id === null) return null;
    const place = this.places().find((q) => q.id === v.place_id);
    if (!place) return null;
    const rows = this.db.prepare(
      'SELECT ts,lat,lon,accuracy,speed FROM location_points WHERE person=? AND ts>=? AND ts<=? ORDER BY ts ASC LIMIT 200',
    ).all(person, v.arrived_ms, Date.now() + FUTURE_TOLERANCE_MS) as Array<{ ts: number; lat: number; lon: number; accuracy: number | null; speed: number | null }>;
    return {
      place_id: v.place_id,
      arrived_ms: v.arrived_ms,
      exited: this.exitedSince(person, v.place_id, v.arrived_ms),
      fixes: rows.map((r) => ({
        ts: r.ts, accuracy: r.accuracy, speed: r.speed,
        depth_m: place.radius_m - haversineM(r.lat, r.lon, place.lat, place.lon),
      })),
    };
  }

  private placeName(id: string | null, gap = false): string {
    // Not reporting is not being out. A gap row says so in the one place the
    // UI reads a label from.
    if (gap) return 'No data';
    if (id === null) return 'Away';
    // A deleted place leaves its id behind on the rows it used to resolve.
    // History is not rewritten when someone removes a place, so fall back to
    // the id rather than relabelling a past stay as "Away".
    return this.places().find((p) => p.id === id)?.name ?? prettify(id);
  }

  private homePlace(): Place | null {
    const all = this.places();
    return all.find((p) => p.id === 'home')
      ?? all.find((p) => p.ha_zone === 'zone.home')
      ?? null;
  }

  /**
   * Seed `places` from HA's own `zone.*` entities, once.
   *
   * Today that is only `zone.home`, radius 100 m, which is the whole point:
   * Home exists without anyone typing coordinates into a form. The marker
   * makes this one-shot, so a later edit here — a wider radius, a nicer name
   * — is not quietly undone on the next restart.
   *
   * An edit here NEVER writes back to HA. Six automations key off HA's own
   * zone and this module is not allowed to move them.
   */
  private seedPlaces(): void {
    if (this.meta('places_seeded')) return;
    const now = Date.now();
    const ins = this.db.prepare(
      `INSERT INTO places (id,name,lat,lon,radius_m,icon,ha_zone,created_ms,updated_ms)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    );
    let n = 0;
    for (const s of this.ha.states.values()) {
      if (!s.entity_id.startsWith('zone.')) continue;
      const a = s.attributes ?? {};
      const lat = Number(a.latitude);
      const lon = Number(a.longitude);
      const radius = Number(a.radius);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radius)) continue;
      const name = String(a.friendly_name ?? s.entity_id.slice(5));
      const id = slug(name);
      const already = this.db.prepare('SELECT id FROM places WHERE ha_zone = ?').get(s.entity_id);
      if (already) continue;
      const icon = s.entity_id === 'zone.home' ? 'home' : null;
      ins.run(id, name, lat, lon, radius, icon, s.entity_id, now, now);
      n++;
    }
    this.placeCache = null;
    // Only claim the seed happened if it actually found zones. Marking it
    // done after seeding nothing is how a cold-boot race becomes permanent.
    if (n === 0) {
      this.log('people: no zone.* entities visible yet — not marking places as seeded');
      return;
    }
    this.setMeta('places_seeded', new Date(now).toISOString());
    this.log(`people: seeded ${n} place(s) from HA zones`);
  }

  /**
   * Write a place. EVERY place casa keeps is one radius across.
   *
   * `radius_m` is still on the input because the API still accepts and
   * validates one, and this is the only write path — so normalising here is
   * enough and there is deliberately NO migration. Existing rows keep the
   * radius they have until somebody edits them: silently resizing a geofence
   * a person is relying on is a change they never asked for and cannot see.
   *
   * Nothing on screen says the number. See docs/design/map/proposal.md §4.
   */
  upsertPlace(p: { id?: string; name: string; lat: number; lon: number; radius_m?: number;
    icon?: string | null }): Place {
    const write = this.db.transaction((): string => {
      /* Home's radius is HA's zone.home radius whenever HA shows it (Devon,
         2026-12-03: one home radius, HA's). An edit to Home's name or pin
         must not quietly turn it back into casa's generic place radius. */
      const home = this.homePlace();
      const zr = Number(this.ha.states.get('zone.home')?.attributes?.radius);
      const radius = p.id && home && p.id === home.id && Number.isFinite(zr) && zr > 0 ? zr : env.placeRadiusM;
      const now = Date.now();
      let id: string;
      if (p.id) {
        const existing = this.places().find((q) => q.id === p.id);
        if (!existing) throw new Error(`no such place: ${p.id}`);
        this.db.prepare(
          'UPDATE places SET name=?, lat=?, lon=?, radius_m=?, icon=?, updated_ms=? WHERE id=?',
        ).run(p.name, p.lat, p.lon, radius, p.icon ?? existing.icon, now, p.id);
        id = p.id;
      } else {
        // Collisions are real: "Work" for two people, or a place named after a
        // zone that was already seeded. Suffix rather than overwrite.
        id = slug(p.name);
        let n = 2;
        while (this.db.prepare('SELECT 1 FROM places WHERE id = ?').get(id)) id = `${slug(p.name)}-${n++}`;
        this.db.prepare(
          `INSERT INTO places (id,name,lat,lon,radius_m,icon,ha_zone,created_ms,updated_ms)
           VALUES (?,?,?,?,?,?,NULL,?,?)`,
        ).run(id, p.name, p.lat, p.lon, radius, p.icon ?? null, now, now);
      }
      // Invalidate BEFORE reconciling: resolvePlace() below has to see the row
      // that was just written, and a stale cache here was how the first
      // version of this made "add a place" look like it had done nothing.
      this.placeCache = null;
      this.reconcileAll();
      return id;
    });
    const id = this.commit(write);
    return this.places().find((q) => q.id === id)!;
  }

  /** False when the id is unknown or the place mirrors an HA zone. */
  deletePlace(id: string): boolean {
    const write = this.db.transaction((): boolean => {
      const place = this.places().find((q) => q.id === id);
      if (!place) return false;
      // Deleting a mirrored zone here would not delete it in HA, so the next
      // seed-marker reset would bring it back and the UI would look broken.
      // HA owns its zones; this refuses rather than pretending.
      if (place.ha_zone) return false;
      this.db.prepare('DELETE FROM places WHERE id = ?').run(id);
      this.placeCache = null;
      this.reconcileAll();
      return true;
    });
    return this.commit(write);
  }

  /**
   * Run a write transaction, and drop the derivation cache if it rolls back.
   *
   * `reconcileAll()` mutates the in-memory open-visit state as it goes. If the
   * transaction aborts, those writes are gone from the database but the
   * objects in `this.state` still describe them, and the next ingest would
   * derive from a visit that does not exist. Clearing forces a lazy reload
   * from the rows that actually survived.
   */
  private commit<T>(tx: () => T): T {
    try {
      return tx();
    } catch (err) {
      this.placeCache = null;
      this.state.clear();
      throw err;
    }
  }

  /**
   * `upsertPlace` plus the fresh snapshot, as one call.
   *
   * Devon names places from the app and expects the map to change under his
   * thumb, so the route answers with the saved place AND the re-resolved
   * people rather than making the browser fire a second request and show a
   * stale "Away" in between. Agent B's route calls this; nothing outside this
   * module has to know that a place write moves visits.
   */
  savePlace(p: { id?: string; name: string; lat: number; lon: number; radius_m?: number;
    icon?: string | null }): { place: Place; people: PersonLive[] } {
    return { place: this.upsertPlace(p), people: this.live() };
  }

  /** `deletePlace` plus the fresh snapshot. See savePlace(). */
  removePlace(id: string): { deleted: boolean; people: PersonLive[] } {
    return { deleted: this.deletePlace(id), people: this.live() };
  }

  // ------------------------------------------- asking a phone to report ---

  /**
   * ASK ONE PHONE TO REPORT ITS OWN POSITION. The only outbound action the
   * Map tab has, and the only HA write in this module besides the
   * default-off `device_tracker/see` push.
   *
   * Everything that could go wrong with a route that calls a service is
   * closed here rather than at the edge:
   *
   *  · THE SERVICE NAME COMES FROM CONFIG, selected by the member key, and
   *    the resolved string is checked against `LOCATE_SERVICE_PREFIX` before
   *    the call. There is no parameter for it. A request body that names a
   *    service is not read by anything — the same reasoning as
   *    `/ingest/location` taking the person key from the session rather than
   *    the payload.
   *  · THE MESSAGE IS A CONSTANT. `request_location_update` is what a
   *    companion app answers; nothing else is ever sent, and no caller can
   *    choose.
   *  · IT RETURNS, IT DOES NOT WAIT. The phone answers asynchronously through
   *    HA's normal state path, so this resolves as soon as the push is handed
   *    over and never pretends to carry a position.
   *
   * A refusal spends nothing: the limiter's slot is only consumed once a call
   * has really been made.
   */
  async requestLocation(key: string, nowMs = Date.now()): Promise<{
    ok: boolean;
    next_allowed_ms: number;
    reason?: 'no_channel' | 'rate_limited' | 'refused';
    /** Only ever filled for the audit log, and only on a refusal. */
    detail?: string;
  }> {
    const cfg = this.byKey.get(key);
    if (!cfg) return { ok: false, next_allowed_ms: nowMs, reason: 'no_channel' };
    const service = cfg.locate ?? null;
    /* Absent is the collar: nothing to ask, no button offered for it, and no
       sentence about the absent button either. */
    if (service === null) return { ok: false, next_allowed_ms: nowMs, reason: 'no_channel' };
    /* The prefix check. `loadPeople` already refuses to boot on a bad value,
       so reaching this is a config that changed under a running process or a
       caller that built a store by hand — either way it stops here rather
       than becoming a service call nobody meant. */
    if (!locateServiceOk(service)) {
      this.log(`people: refusing to call ${String(service)} — not a ${LOCATE_SERVICE_PREFIX}* service`);
      return {
        ok: false, next_allowed_ms: nowMs, reason: 'refused',
        detail: `locate service for ${key} is not ${LOCATE_SERVICE_PREFIX}*`,
      };
    }
    const verdict = this.locateLimit.check(key, nowMs);
    if (!verdict.ok) {
      return { ok: false, next_allowed_ms: verdict.next_allowed_ms, reason: 'rate_limited' };
    }
    // `notify.mobile_app_x` → domain `notify`, service `mobile_app_x`. Split
    // on the FIRST dot only: a service name may contain more.
    const dot = service.indexOf('.');
    const domain = service.slice(0, dot);
    const name = service.slice(dot + 1);
    this.locateLimit.took(key, nowMs);
    try {
      const r = await this.ha.callService(domain, name, { message: LOCATE_MESSAGE });
      if (r.status >= 300) {
        this.log(`people: locate ${key} -> ${r.status}`);
        return {
          ok: false, next_allowed_ms: verdict.next_allowed_ms, reason: 'refused',
          detail: `upstream ${r.status}`,
        };
      }
    } catch (err) {
      this.log(`people: locate ${key} failed: ${(err as Error).message}`);
      return {
        ok: false, next_allowed_ms: verdict.next_allowed_ms, reason: 'refused',
        detail: (err as Error).message,
      };
    }
    return { ok: true, next_allowed_ms: verdict.next_allowed_ms };
  }

  /** How much of this phone's hourly allowance is spent. For the audit. */
  locateUsed(key: string, nowMs = Date.now()): number {
    return this.locateLimit.usedThisHour(key, nowMs);
  }

  // ----------------------------------------------------------- reconcile ---

  /**
   * How far back a place edit is allowed to look for the start of a stay.
   *
   * Bounded so one tap in the app cannot scan the whole points table. A stay
   * longer than this keeps its original arrival time, which is the safe end to
   * be wrong on: it under-claims rather than inventing a day-long presence.
   */
  private static readonly RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;

  private reconcileAll(): void {
    for (const c of this.cfg) this.reconcile(c.key);
  }

  /**
   * Re-resolve the present after a place was added, moved, resized or deleted.
   *
   * Places are edited from the app in real time, so a write is not just a row:
   * the person standing in the middle of the new place is in it NOW, and the
   * open visit has to say so before the response goes back.
   *
   * The arrival is back-dated honestly. Devon standing in his office naming it
   * should read "here since 8:31 AM" — the moment he actually got there —
   * not "here since just now", which is the one number the feature exists to
   * provide. So this walks back through his recent points and takes the first
   * of the consecutive run that also falls inside the new place.
   *
   * The walk-back never crosses the open visit's own arrival: the run of
   * "nowhere named" points before Devon reached the office is a stay that has
   * already been closed, and extending into it would leave two overlapping
   * rows claiming the same minutes.
   *
   * Past points and visits OUTSIDE that window are deliberately left alone —
   * re-resolving the whole history on every radius tweak would rewrite days
   * Devon had already looked at.
   */
  private reconcile(person: string): void {
    const st = this.stateOf(person);
    const latest = this.db.prepare(
      'SELECT ts,lat,lon,accuracy,battery,place_id,source FROM location_points WHERE person=? AND ts<=? ORDER BY ts DESC LIMIT 1',
    ).get(person, Date.now() + FUTURE_TOLERANCE_MS) as PointRow | undefined;
    // Nobody with no position at all gets an invented one. A person whose
    // phone has never reported has no open visit and should not acquire one.
    if (!latest) return;

    const places = this.places();
    /*
     * The geometric resolver, NOT the hysteresis layer.
     *
     * Hysteresis exists to ignore sensor noise. A place edit is not noise — it
     * is Devon telling the app something — and holding a shrunk radius back
     * until he physically walks 50 m further would make the edit look like it
     * had not worked, which is the complaint this whole path exists to answer.
     */
    const resolved = resolvePlace(places, latest.lat, latest.lon)?.id ?? null;
    st.last = { ts: latest.ts, lat: latest.lat, lon: latest.lon, place: resolved };

    if (!st.visit) {
      // Points but no open visit: a purge took it, or the person's first point
      // predates this code. Start the chain again from where they are.
      this.openVisit(st, person, resolved, latest.ts, latest.lat, latest.lon, latest.source, false);
      this.db.prepare('UPDATE location_points SET place_id=? WHERE person=? AND ts>=?')
        .run(resolved, person, latest.ts);
      return;
    }
    if (st.visit.place_id === resolved) return;

    const floor = latest.ts - People.RECONCILE_WINDOW_MS;
    const window = this.db.prepare(
      'SELECT ts,lat,lon FROM location_points WHERE person=? AND ts>=? AND ts<=? ORDER BY ts DESC LIMIT 5000',
    ).all(person, floor, latest.ts) as Array<{ ts: number; lat: number; lon: number }>;

    let arrival = latest.ts;
    let at = { lat: latest.lat, lon: latest.lon };
    // True when the walk-back never found a point that disagrees — so there is
    // no evidence of when this stay began, only that it began before the
    // window. Splitting then would invent an arrival exactly 24 h ago, so the
    // whole open visit is relabelled and keeps the arrival it already had.
    let exhausted = true;
    for (const row of window) {
      if ((resolvePlace(places, row.lat, row.lon)?.id ?? null) !== resolved) {
        exhausted = false;
        break;
      }
      arrival = row.ts;
      at = { lat: row.lat, lon: row.lon };
    }

    if (exhausted || arrival <= st.visit.arrived_ms) {
      /*
       * The run covers the whole open stay, which is what a DELETE looks like:
       * every point of the office visit now resolves to nowhere. Relabel the
       * row in place instead of closing it and opening a replacement at the
       * same instant — that would leave a zero-length visit behind, and a
       * timeline full of 0-minute stays is worse than no timeline.
       */
      // A relabelled row is an observed stay again, whatever it used to be.
      this.db.prepare('UPDATE place_visits SET place_id=?, gap=0, last_place=NULL WHERE id=?')
        .run(resolved, st.visit.id);
      st.visit = { ...st.visit, place_id: resolved };
      arrival = st.visit.arrived_ms;
    } else {
      const from = this.closeOpen(st, arrival);
      this.openVisit(st, person, resolved, from, at.lat, at.lon, latest.source, false);
      arrival = from;
    }

    // Keep the point rows agreeing with the visit that now covers them. Only
    // the reconciled run is re-stamped, so this is bounded by the same window.
    this.db.prepare('UPDATE location_points SET place_id=? WHERE person=? AND ts>=?')
      .run(resolved, person, arrival);
  }

  // --------------------------------------------------------------- ingest ---

  private stateOf(person: string): PersonState {
    const cached = this.state.get(person);
    if (cached) return cached;
    /*
     * `ts <= now` excludes a future-stamped row, and that is a self-heal, not
     * a theory: the build before the future guard could WRITE such a row, and
     * adopting it as `last` would re-freeze derivation on every restart for as
     * long as its timestamp stayed ahead. Refusing them at ingest stops new
     * ones; this is how an existing one stops mattering.
     */
    const last = this.db.prepare(
      'SELECT ts,lat,lon,place_id FROM location_points WHERE person=? AND ts<=? ORDER BY ts DESC LIMIT 1',
    ).get(person, Date.now() + FUTURE_TOLERANCE_MS) as
      { ts: number; lat: number; lon: number; place_id: string | null } | undefined;
    const visit = this.db.prepare(
      'SELECT id,place_id,arrived_ms FROM place_visits WHERE person=? AND left_ms IS NULL ORDER BY arrived_ms DESC LIMIT 1',
    ).get(person) as { id: number; place_id: string | null; arrived_ms: number } | undefined;
    const fresh: PersonState = {
      last: last ? { ts: last.ts, lat: last.lat, lon: last.lon, place: last.place_id } : null,
      visit: visit ?? null,
    };
    this.state.set(person, fresh);
    return fresh;
  }

  /**
   * The one write path. Every source goes through here.
   *
   * `stored: false` is the normal case, not an error — a parked phone reports
   * constantly and most of those points are the same point.
   */
  ingest(p: IngestPoint): { stored: boolean; place_id: string | null; reason?: string } {
    if (!this.byKey.has(p.person)) return { stored: false, place_id: null, reason: 'unknown person' };
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)
      || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) {
      return { stored: false, place_id: null, reason: 'no fix' };
    }
    const ts = Number.isFinite(p.ts_ms) ? Math.round(p.ts_ms) : Date.now();
    // Refused, not stored and not clamped. A clamp would still advance
    // `st.last` past every subsequent real fix; routes.ts clamping to +24 h
    // left derivation frozen for a day and never covered the HA path at all.
    if (ts > Date.now() + FUTURE_TOLERANCE_MS) {
      return { stored: false, place_id: null, reason: 'timestamp_in_future' };
    }
    /*
     * PAUSED: REFUSED HERE, FOR EVERY SOURCE. Not stored, so not shown, not
     * announced, not used for place alerts, drive summaries or Home
     * Assistant. Two tests, both needed: paused NOW (a backlog the phone took
     * before the pause but uploads during it would otherwise move the map
     * while the person is "paused"), and the fix was TAKEN during a pause (a
     * phone that was offline uploads it after the resume).
     */
    if (this.isPaused(p.person) || this.pausedAt(p.person, ts)) {
      return { stored: false, place_id: null, reason: 'paused' };
    }
    if (!p.source.startsWith('casa:') && this.isLateRelay(p.person, ts, p.lat, p.lon, p.accuracy ?? null)) {
      return { stored: false, place_id: null, reason: 'late_relay' };
    }
    const st = this.stateOf(p.person);
    /* Heard from: a forward fix that passed validation, kept or not — from
       CASA'S OWN collector only. Contact is what Home Assistant's stale fuse
       runs on, and an HA-sourced fix keeping Casa's tracker alive is the echo
       that made device_tracker.casa_devon a copy of the companion app. */
    if (p.source.startsWith('casa:') && (st.last === null || ts >= st.last.ts)) this.noteContact(p.person, ts);
    /*
     * The first fix after a pause is ALWAYS stored, even if it is within the
     * throttle of the last pre-pause point: it is the one that says "sharing
     * again", and Home Assistant waits for a post-resume fix before it shows
     * the person again.
     */
    const afterPause = st.last !== null && st.last.ts < this.lastPauseEnd(p.person);

    /*
     * Out-of-order points are stored but do not drive derivation.
     *
     * The backfill queues the live stream so this is rare, but a chunk that
     * retries, or a companion-app fix that arrives with an older
     * `last_updated` than the one before it, must not be able to walk the
     * visit machine backwards. Such a point is history: worth keeping in the
     * track, not worth re-opening a closed stay for.
     */
    const forward = st.last === null || ts >= st.last.ts;
    /*
     * Hysteresis only applies going forward. `st.last.place` is where the
     * person is NOW, which says nothing about where they were when a
     * ten-day-old recorder row was recorded, so a historic point is resolved
     * geometrically and judged on its own coordinates.
     */
    const placeId = forward
      ? this.placeFor(st.last?.place ?? null, p.lat, p.lon, p.accuracy ?? null)
      : resolvePlace(this.places(), p.lat, p.lon)?.id ?? null;
    const prev: TrackPoint | null = forward
      ? (st.last ? { ts: st.last.ts, lat: st.last.lat, lon: st.last.lon, accuracy: null } : null)
      : (this.db.prepare(
        'SELECT ts,lat,lon,accuracy FROM location_points WHERE person=? AND ts<? ORDER BY ts DESC LIMIT 1',
      ).get(p.person, ts) as TrackPoint | undefined) ?? null;
    const placeChanged = forward && st.last !== null && st.last.place !== placeId;
    /*
     * A point that would change the DERIVED state is never redundant.
     *
     * The throttle compares against the last POINT, which is the right test
     * for "is this row worth keeping". It is the wrong test for "does the
     * visit chain still agree with reality": if the open visit names a
     * different place than this fix resolves to, or there is no open visit at
     * all while points exist, the chain needs this fix to repair itself — and
     * without this it was unreachable, because a re-sent fix is always within
     * 0 m and 0 s of itself and so always throttled.
     */
    const chainStale = forward && (st.visit === null || st.visit.place_id !== placeId);

    const boosted = (this.boosts.get(p.person) ?? 0) > Date.now();
    if (!shouldStore(prev, { ts, lat: p.lat, lon: p.lon },
      boosted ? LIVE_MIN_METRES : env.locationMinMetres, boosted ? LIVE_MIN_SEC : env.locationMinSec,
      placeChanged || chainStale || (forward && afterPause))) {
      return { stored: false, place_id: placeId, reason: 'throttled' };
    }

    // The row and the visit it implies are one change. Half of this applied —
    // a point with no visit, or a closed visit whose replacement never
    // inserted — is the state nothing downstream can recover from.
    const apply = this.db.transaction((): boolean => {
      // UNIQUE(person, ts, source) plus OR IGNORE is what makes a re-run of the
      // backfill — or an iOS client retrying a POST it never saw the reply to —
      // free instead of a duplicate trail.
      const res = this.db.prepare(
        `INSERT OR IGNORE INTO location_points
           (person, ts, lat, lon, accuracy, speed, course, battery, place_id, source, trigger, burst)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(p.person, ts, p.lat, p.lon, p.accuracy ?? null, p.speed ?? null,
        p.course ?? null, p.battery ?? null, placeId, p.source,
        /* OR IGNORE means a replayed point keeps the trigger it was first
           stored with. That is the right way round: the first delivery is the
           one that happened, and a re-send must not be able to rewrite
           provenance. */
        typeof p.trigger === 'string' && p.trigger !== '' ? p.trigger : null,
        typeof p.burst === 'number' && Number.isInteger(p.burst) && p.burst > 0 ? p.burst : null);
      /*
       * Derivation runs whether or not the row was new.
       *
       * It used to return early on a collision, so a point that duplicated an
       * existing (person, ts, source) but carried a PLACE CHANGE — the same
       * instant re-reported after a place edit, or a backfill chunk overlapping
       * a live fix — left the open visit stale forever. The row is the same
       * either way; the visit still has to follow it.
       */
      if (forward) {
        const lastTs = st.last?.ts ?? null;
        st.last = { ts, lat: p.lat, lon: p.lon, place: placeId };
        this.deriveVisit(p.person, st, ts, p.lat, p.lon, placeId, p.source, lastTs);
      }
      return res.changes > 0;
    });
    const stored = this.commit(apply);
    if (stored) {
      this.pushToHa(p);
      /* AFTER the commit and after the HA mirror, so a listener can never be
         the reason a point is not in the table. `announce` swallows throws for
         the same reason. */
      this.announce(p.person);
    }
    return stored
      ? { stored: true, place_id: placeId }
      : { stored: false, place_id: placeId, reason: 'duplicate' };
  }

  /**
   * Which place a fix counts as being in, given where the person already was.
   *
   * `resolvePlace()` stays pure and geometric; this is the stateful layer on
   * top, and it exists because the pure answer flaps. A phone sitting
   * motionless on a worktop 100 m from the centre of a 100 m place produced
   * twenty visits in six and a half minutes — each one a real row, each one
   * closing and opening a stay, and the day's timeline was unreadable.
   *
   * Asymmetric on purpose: ENTER at the radius, LEAVE only once past the
   * radius plus a margin. The margin is the larger of the fix's own accuracy
   * and `CASA_LOCATION_EXIT_MARGIN_M`, because a 200 m fix cannot distinguish
   * either side of the line and should not be allowed to try.
   */
  private placeFor(
    current: string | null, lat: number, lon: number, accuracy: number | null,
  ): string | null {
    // Too coarse to rule on. The point is still stored — the trail wants it —
    // but the place it implies is whatever was already true.
    if (accuracy !== null && accuracy > env.locationPlaceAccuracyMax) return current;

    const places = this.places();
    const entered = resolvePlace(places, lat, lon);
    if (entered && entered.id === current) return current;

    if (current !== null) {
      const held = places.find((q) => q.id === current);
      // A `current` naming a place that no longer exists has nothing to hold.
      if (held) {
        const d = haversineM(lat, lon, held.lat, held.lon);
        const margin = Math.max(accuracy ?? 0, env.locationExitMarginM);
        if (d <= held.radius_m + margin) {
          // Inside the exit margin — but a fix that is FIRMLY inside a
          // different place has crossed a real boundary, and holding it back
          // would pin someone to their driveway when they walk next door.
          return entered ? entered.id : current;
        }
      }
    }
    return entered?.id ?? null;
  }

  /**
   * Maintain the open visit (`left_ms IS NULL`) for one person.
   *
   * A visit is a stay: `place_id` null means away / in transit, which is a
   * first-class row rather than a hole, because "left home at 08:12, arrived
   * at work at 08:41" needs the 29 minutes in between to exist.
   */
  private deriveVisit(
    person: string, st: PersonState, ts: number, lat: number, lon: number,
    placeId: string | null, source: string, lastTs: number | null,
  ): void {
    if (!st.visit) {
      this.openVisit(st, person, placeId, ts, lat, lon, source, false);
      return;
    }

    const samePlace = st.visit.place_id === placeId;
    const gapped = lastTs !== null && ts - lastTs > VISIT_GAP_MS;

    /*
     * A NAMED place bridges a silence. The absence of one does not.
     *
     * These two branches look like they ought to be symmetrical and they are
     * not, on purpose — do not unify them.
     *
     *   "At Work at 09:00 and at Work at 17:00" is good evidence of having
     *   been at Work in between. That is what makes a sparse workday derive as
     *   ONE stay instead of twelve 12-minute fragments, and it must stay.
     *
     *   "Somewhere unnamed at 22:00 and somewhere unnamed at 16:00 the next
     *   day" is evidence of nothing whatsoever. `away` is not a place; it is
     *   the absence of one, and it says nothing at all about the interval
     *   between two sightings.
     *
     * Treating `null === null` as "same place" merged those, and on ten days
     * of real data it produced ONE open `away` row 238 hours long — 9.9 days,
     * containing an 18-hour silence — for someone who slept at home every
     * night. The phone had simply never reported a home-resolving fix: iOS
     * reports a burst of fixes while moving and goes quiet when stationary, so
     * of 401 imported points only eleven were within 100 m of the house.
     *
     * The representative lat/lon stays the arrival point for both kinds of
     * visit: using the place centre for a place and the first fix for an away
     * stretch would be two rules, and the away rows are the ones the map
     * actually draws a pin for.
     */
    if (samePlace && (placeId !== null || !gapped)) return;

    if (gapped) {
      /*
       * A hole, and the person came out of it somewhere else. We know they
       * were at the old place at `lastTs` and are at the new one now, and
       * nothing about the hours in between. So: close the stay at the last fix
       * actually inside it, record the unknown interval AS unknown, and open
       * the new stay at this fix.
       *
       * The alternative — one long "Away" row — would be a claim, and the
       * wrong one: a phone in a pocket in a basement is not out.
       */
      /*
       * `last_place` is the point of this row, not decoration.
       *
       * A stay with exactly ONE fix is the NORMAL shape for a night at home,
       * not an edge case: the companion app reports a burst while moving and
       * goes quiet on arrival, so of one person's 401 imported points over ten
       * days only eleven were within 100 m of home. Such a stay cannot be
       * given a duration — we know where they were at `lastTs` and nothing
       * about any instant after it — and `closeOpen` therefore removes it
       * rather than writing a zero-length row.
       *
       * Without `last_place` that removal threw away the only thing the
       * evening contained. The timeline read away → no data → away and never
       * mentioned the house at all, for every night of the import. Now the
       * hole carries who we last saw and where, so the UI can say "no data
       * since 6:04 PM · last seen at Home".
       */
      const seenAt = st.visit.place_id;
      /*
       * The hole starts at `lastTs` — the last fix we actually have — and NOT
       * at whatever `closeOpen` hands back. They are equal today, because a
       * removed one-fix stay arrived at `lastTs` by definition, but writing
       * `from` here would make the boundary depend on how the previous row was
       * disposed of. That is the coupling that turns a tidy-up into a
       * multi-day away row, so the dependency is deliberately not created.
       */
      this.closeOpen(st, lastTs);
      // No coordinates: a hole has no position, and leaving the NEW fix's
      // coordinates on it invited the map to pin the silence where it ended.
      this.db.prepare(
        `INSERT INTO place_visits (person,place_id,arrived_ms,left_ms,lat,lon,source,gap,last_place)
         VALUES (?,NULL,?,?,NULL,NULL,?,1,?)`,
      ).run(person, lastTs, ts, source, seenAt);
      // And the new stay begins at the NEW fix, never back at the old arrival.
      this.openVisit(st, person, placeId, ts, lat, lon, source, false);
      return;
    }

    // An ordinary place change — unless the stay being closed was too short to
    // have been a stay at all.
    if (this.foldNoise(st, person, placeId, ts, lat, lon, source)) return;
    const from = this.closeOpen(st, ts);
    this.openVisit(st, person, placeId, from, lat, lon, source, false);
  }

  private openVisit(
    st: PersonState, person: string, placeId: string | null, ts: number,
    lat: number, lon: number, source: string, gap: boolean,
  ): void {
    const r = this.db.prepare(
      'INSERT INTO place_visits (person,place_id,arrived_ms,left_ms,lat,lon,source,gap) VALUES (?,?,?,NULL,?,?,?,?)',
    ).run(person, placeId, ts, lat, lon, source, gap ? 1 : 0);
    st.visit = { id: Number(r.lastInsertRowid), place_id: placeId, arrived_ms: ts };
  }

  /**
   * Close the open visit at `at`, and return where the next one must start.
   *
   * A zero-length visit is never written. The old code clamped with
   * `Math.max(at, arrived_ms)`, which stopped a NEGATIVE length and
   * guaranteed a zero one every time the visit held a single point — closing
   * it at its own arrival. The timeline filled with 0-minute rows.
   *
   * A row that would close degenerately is deleted outright and its arrival
   * handed to the visit that follows, so the chain stays gapless and no
   * duration is invented for a stay we only ever saw one fix of.
   */
  private closeOpen(st: PersonState, at: number): number {
    const v = st.visit;
    if (!v) return at;
    st.visit = null;
    if (at <= v.arrived_ms) {
      this.db.prepare('DELETE FROM place_visits WHERE id=?').run(v.id);
      return v.arrived_ms;
    }
    this.db.prepare('UPDATE place_visits SET left_ms=? WHERE id=?').run(at, v.id);
    return at;
  }

  /**
   * Was the stay now ending too brief to have been real?
   *
   * Hysteresis stops most boundary flapping, but not all of it: a fix with
   * good reported accuracy can still land a few hundred metres out, and that
   * single point would otherwise split a two-hour stay at home into
   * home / 40-seconds-away / home. A stay shorter than
   * `CASA_LOCATION_MIN_DWELL_SEC` is not a stay, and this is where one is
   * disposed of.
   *
   * THERE ARE THREE DISPOSALS, AND WHICH ONE RUNS DECIDES WHO OWNS THE
   * MINUTES. All three delete the blip; they differ in what covers it:
   *
   *  1. The neighbours are the SAME place (home / 40 s away / home, or away /
   *     20 s at a shop / away). Reopen the previous row and let the stay it
   *     interrupted continue. This is the original case and the one that
   *     keeps the arrival time of a stay that was never really left.
   *
   *  2. A NAMED place passed through, with a different place on each side
   *     (away / 20 s at a shop / home). Extend the previous row over the
   *     blip's minutes and open the new stay at this fix. The 20 seconds
   *     belonged to the drive, not to the shop and not to the arrival —
   *     back-dating the arrival home by the length of the blip would be the
   *     same lie in the other direction.
   *
   * Case 2 is the collector's bug, and it only became reachable at its
   * cadence. At the companion app's sampling, driving past a 100 m place was
   * simply never observed; at 30 seconds it is observed constantly, and every
   * shop on Devon's commute would otherwise have grown an arrival and a
   * departure in his timeline. Measured on five shapes before the fix: only
   * the two same-place ones folded.
   *
   * AND THERE IS DELIBERATELY NO THIRD CASE. A blip with nothing usable
   * before it — the first row this person has, or a `gap` row, which is a
   * statement about missing data and must never be extended over fixes we do
   * have — is LEFT ALONE, even though it is under the dwell threshold. With
   * no neighbour there is no evidence that it was a pass-through rather than
   * the single fix a real stay produced, and a one-fix stay at a named place
   * is the normal shape for a night at home on this household's sampling, not
   * an edge case. Dropping it would throw away the one thing the silence
   * contains — the same loss `last_place` exists to prevent. Guarded by
   * "a short stay after a gap does not reopen the gap row".
   *
   * An UNPLACED blip is never folded by 2 or 3, and that asymmetry is the
   * whole point: a 30-second away row between two named places is a real
   * transit — leaving home and arriving at work — and dropping it would merge
   * two stays into one and claim nobody travelled between them.
   *
   * Returns true when it handled the transition and the caller must not
   * close or open anything.
   */
  private foldNoise(
    st: PersonState, person: string, placeId: string | null, ts: number,
    lat: number, lon: number, source: string,
  ): boolean {
    const v = st.visit;
    if (!v) return false;
    if (ts - v.arrived_ms >= env.locationMinDwellSec * 1000) return false;
    // The row immediately before the open one, by its own join to it.
    const prev = this.db.prepare(
      'SELECT id,place_id,arrived_ms,gap FROM place_visits WHERE person=? AND left_ms=? ORDER BY arrived_ms DESC LIMIT 1',
    ).get(person, v.arrived_ms) as
      { id: number; place_id: string | null; arrived_ms: number; gap: number } | undefined;
    // Nothing to judge the blip against: see "no third case" above.
    if (prev === undefined || prev.gap === 1) return false;

    // Case 1 — the stay was never really left. Reopen it.
    if (prev.place_id === placeId) {
      this.db.prepare('DELETE FROM place_visits WHERE id=?').run(v.id);
      this.db.prepare('UPDATE place_visits SET left_ms=NULL WHERE id=?').run(prev.id);
      st.visit = { id: prev.id, place_id: prev.place_id, arrived_ms: prev.arrived_ms };
      // The blip's points were stamped with the blip's place. Re-stamp them so
      // the rows agree with the visit that now covers them.
      this.db.prepare('UPDATE location_points SET place_id=? WHERE person=? AND ts>=? AND ts<=?')
        .run(placeId, person, v.arrived_ms, ts);
      return true;
    }

    // Only a NAMED blip is a pass-through. See the asymmetry above.
    if (v.place_id === null) return false;

    // Case 2 — the minutes belong to whatever was happening before.
    const arrived = v.arrived_ms;
    this.db.prepare('DELETE FROM place_visits WHERE id=?').run(v.id);
    st.visit = null;
    this.db.prepare('UPDATE place_visits SET left_ms=? WHERE id=?').run(ts, prev.id);
    // `<`, not `<=`: this fix is already stored with the new place and is the
    // first point of the stay now opening.
    this.db.prepare('UPDATE location_points SET place_id=? WHERE person=? AND ts>=? AND ts<?')
      .run(prev.place_id, person, arrived, ts);
    this.openVisit(st, person, placeId, ts, lat, lon, source, false);
    return true;
  }

  /**
   * The iOS collector's fixes, mirrored into HA as a `device_tracker`.
   *
   * Default OFF, and it stays off until casa's own app is the collector.
   * Rule 1 of the design: six automations key off HA's presence, one of which
   * opens the garage door on arrival. A wrong arrival pushed from here would
   * open the garage door of an empty house. Nothing else may be called —
   * `device_tracker.see` is the only HA service this whole module touches.
   *
   * Only `casa:*` sources are ever pushed. Pushing a point that came FROM HA
   * straight back into HA is a feedback loop: the see call changes a tracker
   * state, the subscriber ingests it, and it pushes again.
   */
  private pushToHa(p: IngestPoint): void {
    if (!env.locationPushHa) return;
    if (!p.source.startsWith('casa:')) return;
    const data: Record<string, unknown> = {
      dev_id: `casa_${p.person}`,
      gps: [p.lat, p.lon],
    };
    if (p.accuracy != null) data.gps_accuracy = Math.round(p.accuracy);
    if (p.battery != null) data.battery = p.battery;
    this.ha.callService('device_tracker', 'see', data).then(
      (r) => {
        if (r.status >= 300) this.log(`people: device_tracker.see -> ${r.status}`);
      },
      (e: unknown) => this.log(`people: device_tracker.see failed: ${(e as Error).message}`),
    );
  }

  // ------------------------------------------------------------ ha stream ---

  /**
   * The first configured tracker holding a usable AND RECENT fix.
   *
   * Freshness is not optional. A tracker that keeps its last coordinates and
   * simply stops updating — a companion app the OS has stopped waking, a
   * `device_tracker.see` entity nothing calls any more — still produced a
   * valid-looking fix, stayed the winner forever, and silently discarded every
   * update from the tracker behind it. That is latent while Devon has one GPS
   * tracker and becomes live the day `casa:ios` goes to the front of the list.
   *
   * If every tracker is stale the first one still wins: the companion app can
   * legitimately go 45 minutes between fixes, and "all stale" must degrade to
   * a stale position rather than to no position at all.
   */
  private winningTracker(p: PersonConfig): string | null {
    const now = Date.now();
    let stalest: string | null = null;
    for (const id of p.trackers) {
      const fix = fixOf(this.ha.states.get(id));
      if (!fix) continue;
      if (now - (fix.ts ?? now) <= env.locationStaleSec * 1000) return id;
      stalest ??= id;
    }
    return stalest;
  }

  private fixToPoint(person: string, entityId: string, fix: Fix): IngestPoint {
    return {
      person,
      // A live state with an unparseable `last_updated` is happening now; a
      // recorder row without one is unusable and importDay drops it instead.
      ts_ms: fix.ts ?? Date.now(),
      lat: fix.lat,
      lon: fix.lon,
      accuracy: fix.accuracy,
      // HA's companion app sends neither, and inventing them from consecutive
      // points would put a speed on GPS jitter. casa's own collector has both.
      speed: null,
      course: null,
      battery: fix.battery,
      source: `ha:${entityId}`,
    };
  }

  private onTrackerState(s: HaState): void {
    const person = this.trackerOwner.get(s.entity_id);
    if (!person) return;
    const cfg = this.byKey.get(person);
    if (!cfg) return;
    /*
     * `trackers` is ordered and the first tracker with a fix wins. Once casa's
     * own app is at the front of that list, the companion app's updates are
     * ignored while casa is reporting — without this, the two sources would
     * fight and the trail would zigzag between them.
     *
     * A state change on a tracker that is not the winner is dropped here, and
     * so is a change on a tracker with no coordinates at all.
     */
    if (this.winningTracker(cfg) !== s.entity_id) return;
    const fix = fixOf(s);
    if (!fix) return;
    /*
     * HEARTBEAT, NOT A FIX. Tractive's integration rewrites the tracker entity
     * on a timer with the SAME position and a new last_updated; storing that
     * made a collar that had been dead for two days look current ("Home" on
     * 12-04, battery frozen at 44% since 12-03 14:47). A collar's genuine
     * reports also move its battery/charging/status sensors; an identical
     * position with no sensor report beside it teaches Casa nothing and is not
     * stored. Only for a device with such sensors; phones are untouched.
     */
    const rep = this.reportMs(cfg);
    const prev = this.stateOf(person).last;
    if (rep !== null && prev && prev.lat === fix.lat && prev.lon === fix.lon
      && rep < (fix.ts ?? Date.now()) - COLLAR_HEARTBEAT_SLACK_MS) return;
    this.offer(this.fixToPoint(person, s.entity_id, fix));
  }

  /**
   * When a collar last REALLY reported: the newest HA report time among its
   * battery / charging / status sensors (`last_reported`, else `last_updated`),
   * or null for a phone, a collar with none of them configured, or none present.
   * Null means "cannot judge by the device", and callers then use the stored fix.
   */
  private reportMs(cfg: PersonConfig): number | null {
    if (cfg.ha_person) return null;
    let best: number | null = null;
    for (const id of [cfg.battery, cfg.charging, cfg.status]) {
      if (!id) continue;
      const st = this.ha.states.get(id);
      if (!st) continue;
      const t = Date.parse(String(st.last_reported ?? st.last_updated ?? ''));
      if (Number.isFinite(t) && (best === null || t > best)) best = t;
    }
    return best;
  }

  /**
   * True only when the power-saving sensor is `on` AND the tracker is `home`.
   * Anything else (sensor off or missing, unavailable, tracker away) is judged
   * by the ordinary freshness rules.
   */
  private savingPower(cfg: PersonConfig): boolean {
    if (cfg.ha_person || !cfg.power_saving) return false;
    if (this.ha.states.get(cfg.power_saving)?.state !== 'on') return false;
    return cfg.trackers.some((t) => this.ha.states.get(t)?.state === 'home');
  }

  private offer(p: IngestPoint): void {
    if (!this.backfilling) {
      this.ingest(p);
      return;
    }
    // Bounded: the import is minutes, not hours, and an unbounded queue behind
    // a wedged HTTP call is how a long-running process quietly eats a container.
    if (this.queued.length < 10_000) this.queued.push(p);
  }

  private drainQueue(): void {
    const pending = this.queued;
    this.queued = [];
    this.backfilling = false;
    pending.sort((a, b) => a.ts_ms - b.ts_ms);
    for (const p of pending) this.ingest(p);
    if (pending.length) this.log(`people: replayed ${pending.length} live point(s) held during backfill`);
  }

  // -------------------------------------------------------------- backfill ---

  /**
   * One-time import of HA's recorder history.
   *
   * This is what gives Devon ten days of timeline on day one instead of an
   * empty map, and it only ever runs once: anything older than
   * `purge_keep_days` has already been purged upstream, so a second run would
   * fetch nothing and a re-run after a month would fetch a different, shorter
   * window. The marker is the whole mechanism.
   *
   * Chunked by 24-hour window rather than by one long request, because the
   * recorder query for ten days of a phone's attributes is slow enough to time
   * out and a single bad response must not cost the other nine days. Every
   * point goes through `ingest()`, so throttling and visit derivation are
   * identical to live — a backfilled day and a live day are indistinguishable
   * downstream, which is the only way the timeline is self-consistent across
   * the boundary.
   *
   * Tolerant by construction: it is startup work for a nice-to-have, and
   * nothing here may stop the service coming up.
   */
  private backfillPending(): boolean {
    if (env.locationBackfillDays <= 0 || this.meta('backfill_done')) return false;
    if (!env.haUrl || !env.haToken) {
      this.log('people: backfill skipped, no HA url/token');
      return false;
    }
    return true;
  }

  private async backfill(): Promise<void> {
    // start() already decided, and the live stream is queued behind that
    // decision. Anything else here would strand the queue.
    if (!this.backfilling) return;
    const days = env.locationBackfillDays;
    let imported = 0;
    try {
      const now = Date.now();
      for (let d = days; d >= 1; d--) {
        const from = now - d * 86_400_000;
        const to = Math.min(now, from + 86_400_000);
        for (const person of this.cfg) {
          try {
            imported += this.importDay(person, await this.history(person.trackers, from, to));
          } catch (err) {
            // One day of one person. Keep going: a partial trail beats none.
            this.log(`people: backfill ${person.key} day -${d} failed: ${(err as Error).message}`);
          }
        }
      }
      this.setMeta('backfill_done', new Date().toISOString());
      this.log(`people: backfill imported ${imported} point(s) over ${days} day(s)`);
    } catch (err) {
      this.log(`people: backfill aborted: ${(err as Error).message}`);
    } finally {
      this.drainQueue();
    }
  }

  private async history(entityIds: string[], fromMs: number, toMs: number): Promise<HaState[][]> {
    // NO `minimal_response` here, deliberately — and do not "fix" that by
    // passing it as false. HA's history endpoint treats these flags as
    // PRESENT-MEANS-TRUE, so `&minimal_response=false` enables it exactly as
    // `=true` would, and a minimal response omits every attribute-only
    // update. For a device_tracker sitting in one place, the new coordinates
    // ARE attribute-only updates: the state stays `home` and the whole trail
    // is dropped. Measured against this recorder on 2026-11-28, one 24-hour
    // window returned 1 row with the param and 33 without it — a ten-day
    // backfill would have imported ten points and looked like an empty map.
    const url = `${env.haUrl}/api/history/period/${new Date(fromMs).toISOString()}`
      + `?end_time=${encodeURIComponent(new Date(toMs).toISOString())}`
      + `&filter_entity_id=${encodeURIComponent(entityIds.join(','))}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${env.haToken}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`history ${res.status}`);
    return (await res.json()) as HaState[][];
  }

  /**
   * Turn one day of recorder history into points.
   *
   * The response is one array per entity. Only ONE tracker's series is used
   * per person per day — the first in `trackers` order that produced any fix
   * at all — because splicing two phones' trails into one day draws a sawtooth
   * between them, and the ordering rule that applies live has to apply here too.
   */
  private importDay(person: PersonConfig, series: HaState[][]): number {
    const byEntity = new Map<string, HaState[]>();
    for (const list of series ?? []) {
      const id = list?.[0]?.entity_id;
      if (id) byEntity.set(id, list);
    }
    for (const trackerId of person.trackers) {
      const list = byEntity.get(trackerId);
      if (!list) continue;
      const points: IngestPoint[] = [];
      for (const s of list) {
        const fix = fixOf({ ...s, entity_id: trackerId });
        // No timestamp means no place in a history: dating it `now` would
        // stack ten days of trail onto this minute.
        if (fix && fix.ts !== null) points.push(this.fixToPoint(person.key, trackerId, fix));
      }
      if (!points.length) continue;
      points.sort((a, b) => a.ts_ms - b.ts_ms);
      let n = 0;
      for (const p of points) if (this.ingest(p).stored) n++;
      return n;
    }
    return 0;
  }

  // ------------------------------------------------------------- retention ---

  /**
   * Drop points past the retention window.
   *
   * Default is 0 — keep forever. Two phones at one point a minute, throttled,
   * is about 35k rows a year, which is nothing next to the clip archive, and
   * "where were we last Christmas" is the kind of question this replaces
   * Life360 to be able to answer.
   *
   * `keepDays` is a parameter so the behaviour is testable without reaching
   * into process.env.
   */
  purge(keepDays = env.locationKeepDays): { points: number; visits: number } {
    if (!keepDays || keepDays <= 0) return { points: 0, visits: 0 };
    const cutoff = Date.now() - keepDays * 86_400_000;
    const points = this.db.prepare('DELETE FROM location_points WHERE ts < ?').run(cutoff).changes;
    /* The decisions about a trail go when the trail goes. */
    this.db.prepare('DELETE FROM collector_events WHERE ts < ?').run(cutoff);
    /*
     * Keyed on `left_ms`, never on `arrived_ms`, and that matters twice:
     *
     *  - An OPEN visit (`left_ms IS NULL`) survives whatever its age. It is
     *    where the person is NOW, and dropping it would make `live()` report
     *    an unknown position for someone who has simply been home for a
     *    fortnight.
     *  - A visit STRADDLING the cutoff — arrived before it, left after it — is
     *    kept whole, arrival time included. So the oldest row in the window
     *    can legitimately claim an arrival older than the retention period.
     *    That is deliberate: truncating it to the cutoff would invent an
     *    arrival, and the first row of a timeline losing its start time is
     *    exactly the thing a reader notices.
     *
     * Visits therefore outlive the points they were derived from. The summary
     * is the durable artefact; the raw trail is the part that costs rows.
     */
    const visits = this.db
      .prepare('DELETE FROM place_visits WHERE left_ms IS NOT NULL AND left_ms < ?')
      .run(cutoff).changes;
    if (points || visits) this.log(`people: purged ${points} point(s), ${visits} visit(s)`);
    return { points, visits };
  }

  // ------------------------------------------------------------------ read ---

  live(): PersonLive[] {
    return this.cfg.map((p) => this.one(p.key)).filter((p): p is PersonLive => p !== null);
  }

  one(key: string): PersonLive | null {
    const cfg = this.byKey.get(key);
    if (!cfg) return null;
    // Same bound as stateOf(): a row stamped in the future must not be the
    // position the map draws, however it got into the table.
    const last = this.db.prepare(
      `SELECT ts,lat,lon,accuracy,battery,place_id,source FROM location_points
        WHERE person=? AND ts<=? ORDER BY ts DESC LIMIT 1`,
    ).get(key, Date.now() + FUTURE_TOLERANCE_MS) as PointRow | undefined;
    const visit = this.db.prepare(
      'SELECT * FROM place_visits WHERE person=? AND left_ms IS NULL ORDER BY arrived_ms DESC LIMIT 1',
    ).get(key) as VisitRow | undefined;
    const nowMs = Date.now();
    /* One read serves the speed and the live fixes, relays removed from both:
       a relay as the newest fix carried no speed and hid the phone's own. */
    const window = last ? Math.max(LIVE_FIXES_MS, SPEED_MAX_DT_MS * 3) : 0;
    const raw = last ? this.db.prepare(
      `SELECT ts,lat,lon,accuracy,speed,course,source FROM location_points
        WHERE person=? AND ts<=? AND ts>=? ORDER BY ts DESC LIMIT 40`,
    ).all(key, nowMs + FUTURE_TOLERANCE_MS, last.ts - window) as LiveFixRow[] : [];
    const clean = liveFixes(raw);
    const recent: SpeedFix[] = clean.slice(-4).reverse().map((f) => ({ ...f }));
    const speed = liveSpeed(recent, nowMs);

    const placeId = visit ? visit.place_id : (last?.place_id ?? null);
    const place = placeId ? this.places().find((q) => q.id === placeId) ?? null : null;
    const home = this.homePlace();

    let distance: number | null = null;
    let bearing: string | null = null;
    if (last && home) {
      // Computed whenever there is a fix, not only when away: the UI decides
      // when to show it, and a surface that sometimes omits a field is harder
      // for the browser to render than one that always carries it.
      distance = Math.round(haversineM(home.lat, home.lon, last.lat, last.lon));
      bearing = bearingOf(home.lat, home.lon, last.lat, last.lon);
    }

    /*
     * HELD: the same verdict Home Assistant's tracker uses (presence()): a
     * saved place the phone has not reported leaving, or an armed departure
     * geofence at an unsaved stop. A phone at rest sends nothing and the
     * geofence is what would break the silence, so a held person is "still
     * there" and drawn fresh, up to HELD_MAX_MS counted from the last
     * contact (a collector upload that carried no new fix still counts).
     * Pause and a reported exit end it (presence()).
     */
    const pr = last ? this.presence(key) : null;
    const report_ms = this.reportMs(cfg);
    /* A collar's fix is only as new as its device's last report. */
    const lastMs = last ? (report_ms !== null ? Math.min(last.ts, report_ms) : last.ts) : null;
    const collarJudged = report_ms !== null && last !== undefined;
    const power_saving = collarJudged && this.savingPower(cfg);
    const collarOld = collarJudged && !power_saving && Math.max(0, Date.now() - lastMs!) > COLLAR_POSITION_OLD_MS;
    const held = !!pr?.held && !collarOld;
    const held_by = held && pr ? pr.held_by : null;
    const contact = collarJudged ? lastMs! : held && last ? Math.max(last.ts, this.lastContact(key) ?? 0) : last?.ts ?? 0;

    /*
     * The same asymmetry as deriveVisit, applied to the present.
     *
     * Derivation can only close an away stretch when the NEXT fix arrives, so
     * between the last fix and the next one the open row still says "away
     * since 22:00". Eighteen hours later that row is a claim about someone's
     * whereabouts that nothing supports — and it is the row the Home tab
     * draws. So a quiet phone with no named place reads as unreported here,
     * with the silence dated from the last fix we actually have.
     *
     * A quiet phone AT a named place is left alone, for the same reason the
     * derivation leaves it alone: the place bridges the silence. "Home since
     * 10 PM" with no fix since is the honest answer, and `stale` already says
     * the reading is not fresh.
     */
    const unreported = last !== undefined && placeId === null && !held
      && Math.max(0, Date.now() - last.ts) > VISIT_GAP_MS;

    const paused = this.pauseOf(cfg.key);
    const silent = collarJudged && Math.max(0, Date.now() - lastMs!) > COLLAR_SILENT_MS;
    const state = !last || unreported || silent
      ? 'unknown'
      : placeId === null
        ? 'away'
        : placeId === 'home' || place?.ha_zone === 'zone.home'
          ? 'home'
          : place?.name ?? prettify(placeId);

    return {
      key: cfg.key,
      name: cfg.name,
      state,
      place_id: placeId,
      place_name: placeId === null ? null : this.placeName(placeId),
      // When unreported, "since" is when the silence began, not when an away
      // stretch nobody can vouch for was opened.
      since_ms: unreported ? last.ts : visit?.arrived_ms ?? null,
      lat: last?.lat ?? null,
      lon: last?.lon ?? null,
      accuracy: last?.accuracy ?? null,
      distance_m: distance,
      bearing,
      ...this.batteryOf(cfg, last),
      battery_state: this.batteryState(cfg),
      geocode: this.entityState(cfg.geocode),
      area: last && placeId === null && !unreported && !paused ? areaOf(last.lat, last.lon) : null,
      last_ms: lastMs,
      report_ms,
      silent,
      power_saving,
      speed_mps: speed ? Math.round(speed.mps * 100) / 100 : null,
      speed_src: speed ? speed.src : null,
      // max(0, …) because a point stamped slightly ahead of this container's
      // clock would otherwise produce a negative age and read as fresh — the
      // exact pairing that made a future-stamped fix look live forever.
      stale: last ? Math.max(0, Date.now() - contact) > (collarJudged ? (power_saving ? COLLAR_SILENT_MS : COLLAR_POSITION_OLD_MS) : held ? HELD_MAX_MS : env.locationStaleSec * 1000) : true,
      held,
      held_by,
      confirmed_ms: collarJudged ? null : this.confirmedOf(key, held, last?.ts),
      rest_since_ms: pr && held_by === 'departure' ? this.restingSince(key, { ts: pr.fix_ts, lat: pr.lat, lon: pr.lon, accuracy: pr.accuracy, speed: pr.speed }) : null,
      gap: unreported,
      source: last?.source ?? null,
      /* From the absence of `ha_person` and nothing else. The browser draws a
         tracker as a different shape and must not guess this from a name, a
         battery entity's suffix or the source string. */
      kind: cfg.ha_person ? 'person' : 'tracker',
      /* A boolean, never the service name. */
      locate: locateServiceOk(cfg.locate),
      paused,
      ...this.liveOf(clean, last, paused !== null, unreported, nowMs, contact, held, collarJudged),
    };
  }

  /**
   * The live_fixes / heading_deg pair for one(). Empty whenever the row is
   * not a live position: paused, a silence, or stale by the same fuse `stale`
   * uses. Only fixes inside LIVE_FIXES_MS of NOW are sent (a parked phone's old drive-in is not replayed).
   */
  private liveOf(
    clean: LiveFix[], last: PointRow | undefined, paused: boolean, unreported: boolean,
    nowMs: number, contact: number, held: boolean, collar = false,
  ): { live_fixes: LiveFix[]; heading_deg: number | null } {
    const none = { live_fixes: [], heading_deg: null };
    if (!last || paused || unreported || !clean.length) return none;
    if (Math.max(0, nowMs - contact) > (collar ? COLLAR_POSITION_OLD_MS : held ? HELD_MAX_MS : env.locationStaleSec * 1000)) return none;
    const live = clean.filter((f) => nowMs - f.ts <= LIVE_FIXES_MS);
    return { live_fixes: live, heading_deg: liveHeading(live) };
  }

  /**
   * A plain state string from HA, or null.
   *
   * Vida's companion sensors are `disabled_by: integration`, so they are not
   * in the state machine at ALL — not `unavailable`, absent. Her config names
   * none of them, but this is read defensively anyway: the entity may vanish
   * the moment she toggles a sensor off in the app, and a crash in `live()`
   * would take the whole People surface down with it.
   */
  private entityState(entityId: string | null | undefined): string | null {
    if (!entityId) return null;
    const s = this.ha.states.get(entityId);
    if (!s) return null;
    if (s.state === 'unknown' || s.state === 'unavailable' || s.state === '') return null;
    return s.state;
  }

  private batteryOf(cfg: PersonConfig, last: PointRow | undefined): { battery: number | null; battery_at: number | null } {
    // The null check has to be explicit: `Number(null)` is 0, not NaN, so a
    // missing entity reported every phone as flat until the test caught it.
    const raw = this.entityState(cfg.battery);
    if (raw !== null && Number.isFinite(Number(raw))) {
      const st = this.ha.states.get(cfg.battery!);
      const t = Date.parse(String(st?.last_reported ?? st?.last_updated ?? ''));
      return { battery: Math.round(Number(raw)), battery_at: Number.isFinite(t) ? t : null };
    }
    // The companion app also puts battery_level on the tracker itself on some
    // versions, which is the only reading Vida has any chance of having. It is
    // as old as the fix it rode on, and says so: a number with no age looks live.
    return last?.battery != null ? { battery: last.battery, battery_at: last.ts } : { battery: null, battery_at: null };
  }

  /**
   * Charging / discharging / full, when HA has it.
   *
   * Derived from the configured battery entity rather than named separately in
   * the YAML: the companion app always creates the pair, and a second nullable
   * field per person for a string nobody will ever set differently is config
   * nobody will maintain. Guarded by existence, so a wrong guess is a null.
   *
   * The dog's collar broke both halves of that, so it says what it means:
   *
   *  - it reports charging as a `binary_sensor`, whose state is `on`, and the
   *    UI's charging test looks for the WORD — `on` is not one. Mapped here,
   *    and `off` becomes null rather than "not charging": the badge only ever
   *    says charging, so a false reads the same as no reading;
   *  - its percentage lives on `sensor.<id>_battery`, which does not end in
   *    `_battery_level`, so the derivation below was a no-op that looked up
   *    the PERCENTAGE entity and returned "62" as a battery state. Nothing
   *    renders it today, but a number masquerading as a state on a field
   *    consumers test for the word "charging" is a trap set for later.
   */
  private batteryState(cfg: PersonConfig): string | null {
    if (cfg.charging) {
      const s = this.entityState(cfg.charging);
      return s === 'on' ? 'charging' : s === 'off' ? null : s;
    }
    if (!cfg.battery) return null;
    const derived = cfg.battery.replace(/_battery_level$/, '_battery_state');
    if (derived === cfg.battery) return null;
    return this.entityState(derived);
  }

  timeline(key: string, dayISO: string, tz: string):
  { visits: Visit[]; track: TrackPoint[]; truncated: boolean } {
    if (!this.byKey.has(key) || !DAY.test(dayISO)) {
      return { visits: [], track: [], truncated: false };
    }
    const { start, end } = dayRange(dayISO, tz);
    // Overlap, not containment: the stay that started at 22:00 yesterday and
    // the one still open now both belong on this day.
    const rows = this.db.prepare(
      `SELECT * FROM place_visits
        WHERE person=? AND arrived_ms < ? AND (left_ms IS NULL OR left_ms > ?)
        ORDER BY arrived_ms ASC`,
    ).all(key, end, start) as VisitRow[];
    // `truncated` was being dropped here, so a dense day silently drew a
    // thinned track with nothing telling the UI it was thinned.
    const t = this.track(key, start, end, TRACK_MAX);
    /*
     * `kind` is decided HERE rather than in `toVisit()`, because this is the
     * one place the day's own track is already in hand — the journey rule is
     * a question about fixes inside a row, and nothing else in this file has
     * both halves at once. No extra query, no extra column, no migration.
     *
     * Thinning is harmless to it: `thinTrack` only ever REMOVES points and
     * always keeps both endpoints, so the first-to-last distance a promotion
     * turns on is exactly the same on a thinned track as on the full one.
     */
    const now = Date.now();
    let prevKind: Visit['kind'] | null = null;
    return {
      visits: rows.flatMap((r) => {
        const v = this.toVisit(r, start, end);
        const pts = fixesInVisit(t.track, v, now);
        const kind = visitKind(v, pts);
        // The stored row's verdict: a hole after a drive that parked somewhere
        // unsaved is still "after a drive" for heldGap's arrival-speed rule.
        const held = r.gap === 1 ? this.heldGap(key, r, prevKind === 'journey') : null;
        prevKind = kind;
        const row: Visit = {
          ...v,
          kind,
          held_name: held?.name ?? null,
          held_place_id: held?.place_id ?? null,
          held_lat: held?.lat ?? null,
          held_lon: held?.lon ?? null,
        };
        return kind === 'journey' ? splitJourney(row, pts, { from: start, to: end }) : [row];
      }),
      track: t.track,
      truncated: t.truncated,
    };
  }

  /**
   * One visit row, as the API shape.
   *
   * `minutes` is clipped to `[from, to]` when a window is given, because a
   * visit is deliberately allowed to straddle a day boundary: the stay that
   * began at 22:00 yesterday and is still open belongs on both days. Unclipped,
   * yesterday's page reported "Home, 1500 minutes" on a 1440-minute day.
   * `arrived_ms` / `left_ms` stay raw — the UI shows the real arrival time,
   * only the duration is per-day.
   */
  private toVisit(r: VisitRow, from = -Infinity, to = Infinity): Visit {
    const start = Math.max(r.arrived_ms, from);
    const end = Math.min(r.left_ms ?? Date.now(), to);
    return {
      id: r.id,
      person: r.person,
      place_id: r.place_id,
      place_name: this.placeName(r.place_id, r.gap === 1),
      arrived_ms: r.arrived_ms,
      left_ms: r.left_ms,
      minutes: Math.max(0, Math.round((end - start) / 60_000)),
      lat: r.lat,
      lon: r.lon,
      gap: r.gap === 1,
      last_place_id: r.last_place,
      // The real name, not 'No data' — this field is the thing that rescues
      // the label, so it must never inherit the gap row's own.
      last_place_name: r.last_place === null ? null : this.placeName(r.last_place),
      area_name: r.place_id === null && r.gap !== 1 && r.lat !== null && r.lon !== null ? namedArea(r.lat, r.lon) : null,
      /* The safe answer, so a caller that builds a Visit without the day's
         track in hand can never hand out a journey by omission. `timeline()`
         is the one place that knows enough to promote anything, and it
         overwrites this. */
      kind: r.gap === 1 ? 'gap' : 'stay',
      held_name: null,
      held_place_id: null,
      held_lat: null,
      held_lon: null,
    };
  }

  /**
   * IS THIS HOLE A PERSON SITTING STILL? (2026-12-06)
   *
   * A phone at rest sends nothing — iOS only wakes it on a region exit or a
   * significant change — so a long silence between a stop and the next move
   * is the NORMAL shape of a stationary person, and labelling it "No
   * location" told Devon nothing true. This decides when the silence can
   * instead be called by its place. ALL of these must hold, else the hole
   * stays an unknown (fail visibly, never act on bad data):
   *
   *  1. there is a fix at or before the hole starts AND one at or after it
   *     ends (both brackets exist; an open/tail hole has no end, so never);
   *  2. the silence is under HELD_MAX_MS — the same 12 h the live "held at a
   *     place" rule trusts. Longer reads as stale;
   *  3. the last fix before was a STOP, not mid-drive: speed unknown or under
   *     HELD_SLOW_MPS. A phone that went quiet at 30 m/s went somewhere.
   *     EXEMPT when the row before is a journey ending there: the arrival fix
   *     of a drive still carries driving speed (the 2026-12-06 Bend City gap);
   *  4. the first fix after is within HELD_NEAR_M (1.5 km) of the last one before —
   *     the next movement starts from where the person was. If it surfaces
   *     far away they travelled while unreported, and that stays unknown;
   *  5. a name exists: the saved place last seen (`last_place`), else the
   *     saved place containing the last fix, else the gazetteer's town (of the last fix, else of the next one).
   *     "Unknown area" is not a name.
   *
   * Read-time only: no schema change, the stored hole is untouched.
   */
  private heldGap(person: string, r: VisitRow, afterDrive = false):
  { name: string; place_id: string | null; lat: number; lon: number } | null {
    if (r.left_ms === null || r.left_ms - r.arrived_ms >= HELD_MAX_MS) return null;
    const before = this.db.prepare(
      'SELECT ts,lat,lon,speed,place_id FROM location_points WHERE person=? AND ts<=? ORDER BY ts DESC LIMIT 1',
    ).get(person, r.arrived_ms) as
      { ts: number; lat: number; lon: number; speed: number | null; place_id: string | null } | undefined;
    const after = this.db.prepare(
      'SELECT lat,lon FROM location_points WHERE person=? AND ts>=? ORDER BY ts ASC LIMIT 1',
    ).get(person, r.left_ms) as { lat: number; lon: number } | undefined;
    if (!before || !after) return null;
    if (!afterDrive && before.speed !== null && before.speed >= HELD_SLOW_MPS) return null;
    if (haversineM(before.lat, before.lon, after.lat, after.lon) > HELD_NEAR_M) return null;
    const id = r.last_place ?? before.place_id;
    if (id !== null) return { name: this.placeName(id), place_id: id, lat: before.lat, lon: before.lon };
    const town = namedArea(before.lat, before.lon) ?? namedArea(after.lat, after.lon);
    return town ? { name: town, place_id: null, lat: before.lat, lon: before.lon } : null;
  }

  /** True when a non-casa point at `ts` exactly copies an earlier casa fix (lat, lon, accuracy) within LATE_RELAY_WINDOW_MS. */
  private isLateRelay(person: string, ts: number, lat: number, lon: number, accuracy: number | null): boolean {
    return !!this.db.prepare(
      `SELECT 1 FROM location_points WHERE person=? AND source LIKE 'casa:%' AND ts<? AND ts>=?
          AND lat=? AND lon=? AND accuracy IS ? LIMIT 1`,
    ).get(person, ts, ts - LATE_RELAY_WINDOW_MS, lat, lon, accuracy);
  }

  track(key: string, fromMs: number, toMs: number, max: number): { track: TrackPoint[]; truncated: boolean } {
    if (!this.byKey.has(key)) return { track: [], truncated: false };
    const cap = Math.max(2, Math.min(Math.round(max) || TRACK_MAX, TRACK_MAX));
    // Already-stored late relays (see LATE_RELAY_WINDOW_MS) are skipped here; the rows stay.
    const rows = this.db.prepare(
      `SELECT ts,lat,lon,accuracy,speed FROM location_points p
        WHERE person=? AND ts>=? AND ts<?
          AND (source LIKE 'casa:%' OR NOT EXISTS (
            SELECT 1 FROM location_points c WHERE c.person=p.person AND c.source LIKE 'casa:%'
              AND c.ts<p.ts AND c.ts>=p.ts-? AND c.lat=p.lat AND c.lon=p.lon AND c.accuracy IS p.accuracy))
        ORDER BY ts ASC`,
    ).all(key, fromMs, toMs, LATE_RELAY_WINDOW_MS) as TrackPoint[];
    if (rows.length <= cap) return { track: rows, truncated: false };
    return { track: thinTrack(rows, cap), truncated: true };
  }

  /**
   * The newest stored point for one person, or null.
   *
   * Exists for the ingest door's plausibility check: "is this fix reachable
   * from the last one we have" needs the last one we have. Read from the
   * table rather than from the in-memory derivation state, because a client
   * draining a backlog is judged against what is stored, and because a
   * caller must not be able to reach into `PersonState`.
   */
  lastPoint(person: string): TrackPoint | null {
    if (!this.byKey.has(person)) return null;
    return (this.db.prepare(
      'SELECT ts,lat,lon,accuracy FROM location_points WHERE person=? ORDER BY ts DESC LIMIT 1',
    ).get(person) as TrackPoint | undefined) ?? null;
  }

  /**
   * WHAT WOKE THE PHONE, counted over a window, per person.
   *
   * The whole reason the column exists. "All slc" and "mostly burst" are two
   * different bugs with two different fixes, and before this the only evidence
   * was the size of the holes in the trail — which cannot tell a burst whose
   * live updates were duty-cycled from no burst at all sitting on the spine's
   * ~300 s floor.
   *
   * READ-ONLY, and nothing else in this class calls it. It is a counter for a
   * diagnostics page; the trail, the places and the visit machine do not know
   * the column is there.
   *
   * Windowed on the point's OWN timestamp, not on when it was received: a
   * phone draining yesterday's backlog is reporting about yesterday, and
   * counting it as today's cadence would be the same lie as stamping a
   * backfilled point `now`. An `untagged` row is either the
   * Home-Assistant-sourced path, which never sets a trigger, or a build from
   * before the field existed.
   */
  triggers(windowMs = 86_400_000, nowMs = Date.now()): TriggerSummary {
    const since = nowMs - windowMs;
    const rows = this.db.prepare(
      `SELECT person, trigger AS trg, COUNT(*) AS n FROM location_points
        WHERE ts >= ? AND ts <= ? GROUP BY person, trigger`,
    ).all(since, nowMs) as Array<{ person: string; trg: string | null; n: number }>;
    const byPerson = new Map<string, TriggerBreakdown>();
    for (const r of rows) {
      const cur = byPerson.get(r.person)
        ?? { since_ms: since, total: 0, untagged: 0, triggers: [] };
      cur.total += r.n;
      if (r.trg === null || r.trg === '') cur.untagged += r.n;
      else cur.triggers.push({ trigger: r.trg, count: r.n });
      byPerson.set(r.person, cur);
    }
    for (const b of byPerson.values()) {
      b.triggers.sort((a, c) => c.count - a.count || a.trigger.localeCompare(c.trigger));
    }
    return { since_ms: since, people: Object.fromEntries(byPerson) };
  }

  /**
   * Persist the collector's decision events. Idempotent per (person, event_id):
   * the phone re-sends a batch it never saw the reply to, and a replay must
   * write nothing twice. Returns how many rows are new.
   *
   * `device` is the credential's subject, from the ROUTE — never from the body.
   */
  recordCollectorEvents(person: string, device: string | null,
    events: readonly CollectorEventWrite[], receivedMs = Date.now()): number {
    if (!this.byKey.has(person) || events.length === 0) return 0;
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO collector_events
         (person, device, event_id, ts, received_ms, kind, reason, burst, speed, accuracy,
          lat, lon, radius, place, motion, motion_access, age_sec, unknown_keys)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    let entry = false;
    const run = this.db.transaction((): number => {
      let n = 0;
      for (const e of events) {
        const added = ins.run(person, device, e.id, Math.round(e.ts_ms), receivedMs, e.kind, e.reason,
          e.burst, e.speed, e.accuracy, e.lat, e.lon, e.radius, e.place, e.motion,
          e.motion_access, e.age_sec,
          e.unknown_keys.length > 0 ? e.unknown_keys.join(',') : null).changes;
        n += added;
        if (added > 0 && e.kind === 'edge' && e.place && ENTRY_EDGES.includes(e.reason ?? '')) entry = true;
      }
      return n;
    });
    const n = run();
    if (entry) {
      for (const fn of this.entryEdgeListeners) {
        try { fn(person); } catch (err) { this.log(`people: entry-edge listener failed: ${(err as Error).message}`); }
      }
    }
    return n;
  }

  /**
   * One person's decision events in [fromMs, toMs] on the PHONE's clock,
   * oldest first. READ-ONLY; for diagnostics and tests. The question it
   * answers is "why didn't a burst start at T": ask for T ± a few minutes.
   */
  collectorEvents(person: string, fromMs: number, toMs: number): CollectorEventRow[] {
    return this.db.prepare(
      `SELECT * FROM collector_events WHERE person=? AND ts BETWEEN ? AND ? ORDER BY ts, id`,
    ).all(person, fromMs, toMs) as CollectorEventRow[];
  }

  /**
   * Saved places, most visited first over the last `sinceMs` (ties and
   * never-visited places keep the saved order). Read-only; the tile warmer
   * (src/tiles.ts) uses it to know which squares of the world this household
   * actually looks at.
   */
  placesByVisits(sinceMs: number): Place[] {
    const rows = this.db.prepare(
      'SELECT place_id id, COUNT(*) n FROM place_visits WHERE place_id IS NOT NULL AND arrived_ms >= ? GROUP BY place_id',
    ).all(sinceMs) as { id: string; n: number }[];
    const n = new Map(rows.map((r) => [r.id, r.n]));
    return this.places().map((p, i) => ({ p, i, n: n.get(p.id) ?? 0 }))
      .sort((a, b) => b.n - a.n || a.i - b.i).map((x) => x.p);
  }

  stats(): { points: number; visits: number; oldest_ms: number | null; backfilled: boolean } {
    const p = this.db.prepare('SELECT COUNT(*) n, MIN(ts) oldest FROM location_points')
      .get() as { n: number; oldest: number | null };
    const v = this.db.prepare('SELECT COUNT(*) n FROM place_visits').get() as { n: number };
    return { points: p.n, visits: v.n, oldest_ms: p.oldest ?? null, backfilled: this.meta('backfill_done') !== null };
  }

  close(): void {
    this.stop();
    this.db.close();
  }
}
