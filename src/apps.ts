/**
 * The Apps surface: dashboards for the things I run that are not the house.
 *
 * Built as a registry rather than a page, because the point of the tab is that
 * there will be more than one app in it. Adding an app means adding an entry
 * to APPS and nothing anywhere else — the routes, the overview and the tab all
 * follow from it.
 *
 * The first entry replaces the `/notivelo-monitor` Home Assistant dashboard,
 * whose 26 Grafana iframes are blank from anywhere without Tailscale:
 * `grafana.devswartz.com` is a LAN-only DNS rewrite, so a phone on cellular
 * resolves nothing. Reading Prometheus directly has no such problem — the same
 * series, through the same gate as everything else in this app.
 */
import { env } from './config.js';

const TIMEOUT = 12_000;

export interface Point { t: number; v: number }
export type State = 'ok' | 'warn' | 'bad' | 'idle';

interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State }
interface Chart { label: string; unit: string; points: Point[]; state?: State; mean?: number }
interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean }

export interface AppCard {
  key: string; name: string; icon: string; value: string; unit?: string;
  sub?: string; state?: State; spark?: number[];
}

export interface AppDetail {
  key: string; title: string; subtitle?: string;
  stats: Stat[]; charts: Chart[]; rows: Row[]; note?: string;
  /** Set by apps whose page has more shape than tiles, charts and rows. */
  notivelo?: NotiveloView;
}

/**
 * Whether the Apps surface may answer at all.
 *
 * The reviewer demo (demo.devswartz.com) runs this same image on the LAN.
 * What keeps real Notivelo users' names off it today is that its env has no
 * CASA_PROMETHEUS_URL — absence, like every other upstream. This adds the
 * belt to those braces: a fixture-mode instance serves an invented house, and
 * an invented house has no apps, so Apps refuses in fixture mode even if a
 * Prometheus URL is ever added to `.env.demo` for some other panel.
 */
export function appsAvailableFor(lookup: (k: string) => string | undefined): boolean {
  if ((lookup('CASA_FIXTURE_FILE') ?? '') !== '') return false;
  return (lookup('CASA_PROMETHEUS_URL') ?? '').trim() !== '';
}

export function appsAvailable(): boolean {
  return appsAvailableFor((k) => (k === 'CASA_FIXTURE_FILE' ? env.fixtureFile
    : k === 'CASA_PROMETHEUS_URL' ? env.prometheusUrl : undefined));
}

// --------------------------------------------------------------- plumbing ---

export interface Sample { metric: Record<string, string>; value: [number, string] }
export interface Series { metric: Record<string, string>; points: Point[] }

async function instant(query: string): Promise<Sample[]> {
  const res = await fetch(
    `${env.prometheusUrl}/api/v1/query?query=${encodeURIComponent(query)}`,
    { signal: AbortSignal.timeout(TIMEOUT) },
  );
  if (!res.ok) throw new Error(`prometheus ${res.status}`);
  const d = (await res.json()) as { data?: { result?: Sample[] } };
  return d.data?.result ?? [];
}

/**
 * `aligned` pins the range to multiples of `step`, so a 5-minute bucket covers
 * the same five minutes on every refresh. Unaligned, the buckets slide with
 * the clock and anything derived from their edges (where an outage starts,
 * whether two runs touch) changes from one refresh to the next.
 */
async function rangeAll(query: string, seconds: number, step: number, aligned = false): Promise<Series[]> {
  const now = Math.floor(Date.now() / 1000);
  const end = aligned ? now - (now % step) : now;
  const res = await fetch(
    `${env.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent(query)}`
      + `&start=${end - seconds}&end=${end}&step=${step}`,
    { signal: AbortSignal.timeout(TIMEOUT) },
  );
  if (!res.ok) throw new Error(`prometheus ${res.status}`);
  const d = (await res.json()) as {
    data?: { result?: { metric?: Record<string, string>; values?: [number, string][] }[] };
  };
  return (d.data?.result ?? []).map((r) => ({
    metric: r.metric ?? {},
    points: (r.values ?? []).map(([t, v]) => ({ t, v: Number(v) })).filter((p) => Number.isFinite(p.v)),
  }));
}

async function range(query: string, hours: number, step: number): Promise<Point[]> {
  return (await rangeAll(query, hours * 3600, step))[0]?.points ?? [];
}

/** A query that failed is an Error value, never an empty result. */
export type Got<T> = T | Error;
const settle = <T>(p: Promise<T>): Promise<Got<T>> =>
  p.catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
const failed = (...xs: unknown[]): Error | undefined =>
  xs.find((x): x is Error => x instanceof Error);

/**
 * Most Notivelo series are published once per environment. One query, indexed
 * by whichever label distinguishes the copies, beats a round trip per value.
 */
function index(rows: Got<Sample[]>, label = 'env'): Map<string, number> {
  const out = new Map<string, number>();
  if (rows instanceof Error) return out;
  for (const s of rows) {
    const k = s.metric[label];
    const v = Number(s.value[1]);
    if (k && Number.isFinite(v)) out.set(k, v);
  }
  return out;
}

/** Two labels at once, keyed "a|b" — `notivelo_tasks{env,status}` and friends. */
function index2(rows: Got<Sample[]>, a: string, b: string): Map<string, number> {
  const out = new Map<string, number>();
  if (rows instanceof Error) return out;
  for (const s of rows) {
    const v = Number(s.value[1]);
    if (Number.isFinite(v)) out.set(`${s.metric[a]}|${s.metric[b]}`, v);
  }
  return out;
}

const first = (rows: Got<Sample[]>): number | null => {
  if (rows instanceof Error || !rows.length) return null;
  const v = Number(rows[0]!.value[1]);
  return Number.isFinite(v) ? v : null;
};

// ----------------------------------------------------------------- format ---

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
const n1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const dash = '—';
/** A count that may be missing: a dash, never a zero standing in for "unknown". */
const c0 = (v: number | null | undefined) => (v == null ? dash : n0(v));

function bytes(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} GB`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} MB`;
  if (v >= 1e3) return `${Math.round(v / 1e3)} kB`;
  return `${Math.round(v)} B`;
}

export function dur(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d >= 1) return `${d}d ${h}h`;
  const m = Math.floor((sec % 3600) / 60);
  return h >= 1 ? `${h}h ${m}m` : `${m}m`;
}

/** "3 days ago" reads better than a timestamp for anything that should be recent. */
export function ago(epoch: number, now = Date.now() / 1000): string {
  const s = now - epoch;
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Availability as people quote it: never rounded UP to 100. */
export function pct(ratio: number): string {
  const p = ratio * 100;
  if (p >= 100) return '100';
  if (p >= 99.9) return (Math.floor(p * 100) / 100).toFixed(2);
  return (Math.floor(p * 10) / 10).toFixed(1);
}

const level = (v: number | null, warn: number, bad: number): State =>
  v == null ? 'idle' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'ok';

function thin(points: Point[], want = 40): number[] {
  if (points.length <= want) return points.map((p) => Math.round(p.v * 100) / 100);
  const step = points.length / want;
  return Array.from({ length: want }, (_, i) =>
    Math.round((points[Math.floor(i * step)]?.v ?? 0) * 100) / 100);
}

// ------------------------------------------------------------- local time ---

/** The house's calendar day, hour and weekday (0 = Monday) for an instant. */
export function localParts(epoch: number, tz: string): { day: string; hour: number; dow: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  }).formatToParts(new Date(epoch * 1000));
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p('weekday'));
  return { day: `${p('year')}-${p('month')}-${p('day')}`, hour: Number(p('hour')) % 24, dow };
}

/** The last `n` calendar days ending today, oldest first, as YYYY-MM-DD. */
export function lastDays(now: number, tz: string, n: number): string[] {
  const [y, m, d] = localParts(now, tz).day.split('-').map(Number) as [number, number, number];
  return Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - (n - 1 - i))).toISOString().slice(0, 10));
}

const shortDate = (epoch: number, tz: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' })
    .format(new Date(epoch * 1000));

// ================================================================ Notivelo ===
//
// The page is in Devon's order: who is using it, whether it is up, whether it
// has room. Everything per-environment and every deeper metric sits in a
// collapsed "more" section that opens itself when one of those things is the
// reason the page is not green.
//
// The rule that shapes all of it: a source that did not answer is shown as
// "unavailable" with the reason, never as 0. "0 active users" from a dead
// exporter is exactly the confident wrong number this house does not want.

export interface Person {
  name: string;
  /** "seen 3h ago" / "3h ago", or "not seen yet" / "no edits yet" */
  last: string;
  sub: string;
  /** Moments of presence (or edits, on the edit basis) per day, oldest first, aligned
   *  with `UsersBlock.days`. Null = no history. */
  days: number[] | null;
  /** Which "active" window this person falls in — the same windows as the counts. */
  when: 'today' | 'week' | 'month' | 'older' | 'never';
  state: State;
  isNew: boolean;
  /** Notes (pages) this person created, not in the trash. Null = the exporter has no figure for them: shown as a dash, never 0. */
  notes: number | null;
  /** Their open tasks. Null = unknown. */
  tasks: number | null;
  /** notes as a share of the busiest person's, 0..100, for the thin bar. Null when notes is null. */
  notesPct: number | null;
}

/** "Notes": live pages (the app calls them pages), trash excluded, reviewer accounts left out like everywhere else. */
export interface NotesBlock {
  /** Why the per-person counts are missing, when only they are. */
  error?: string;
  /** All notes in production, reviewer accounts' notes taken out. Null when the exporter gave no total. */
  total: number | null;
  /** Notes in the trash (not counted in total). */
  trashed: number | null;
  /** Change over the last 30 days, null when there is no history to compare. */
  delta: number | null;
  /** 30-day trend of the total, oldest first. */
  spark: number[] | null;
  /** Whether the per-person counts were published at all. */
  perPerson: boolean;
}

export interface UsersBlock {
  error?: string;
  /**
   * What "active" means on this payload. `seen` = opened the app (latest session
   * refresh or latest edit, whichever is later); `edits` = created or edited
   * something, the fallback while the exporter publishes no last-seen gauge.
   */
  basis?: 'seen' | 'edits';
  /** Set on the edit basis: why readers are not counted. A note, not a fault. */
  seenNote?: string;
  active?: { day: number; week: number; month: number };
  total?: number;
  signups?: { week: number; month: number };
  people?: Person[];
  notes?: NotesBlock;
  /** Local day keys for the per-person strips. */
  days?: string[];
  /** 7 rows (Mon..Sun) × 24 hours of moments (presence or edits, per `basis`), last 30 days. */
  heat?: number[][] | null;
  /** Why the history parts are missing, when only they are. */
  historyError?: string;
  historySince?: string;
  /** How many EXCLUDED_USERS were present in the data and left out. */
  excluded?: number;
  /** "2 reviewer accounts not counted" — set only when `excluded` > 0. */
  excludedNote?: string;
  /** Set when the exporter's own account total disagrees with the accounts listed. */
  countMismatch?: string;
  /**
   * Set when the newest sign of life in the per-user data is older than
   * STALE_AFTER while the collector says it is fine: the exporter may be
   * reading a frozen copy of the database. Shown, never hidden.
   */
  staleNote?: string;
}

export interface Outage {
  /** Estimated start, unix seconds. */
  start: number;
  /** "Sun Nov 29, 2:08 PM", house time. */
  when: string;
  /** Failed time inside the run, e.g. "16m". */
  duration: string;
  /** Set when the failures were intermittent across a longer span: "over 30m". */
  span?: string;
  /** `tunnel`: the app's own health check on CT115 stayed up, so the break was the
   *  tunnel or the internet. `app`: it went down too. `unknown`: no health data. */
  cause: 'tunnel' | 'app' | 'unknown';
  /** Still failing at the latest bucket. */
  ongoing: boolean;
}

export interface UptimeWindow { label: string; pct: string | null; down: string | null; partial?: string; state: State }
export interface UptimeBlock {
  error?: string;
  /** Production from the internet, right now. */
  up?: boolean;
  /** Production's own health check on CT115, right now; null when unknown. */
  local?: boolean | null;
  windows?: UptimeWindow[];
  /** One cell per local day, oldest first, last 30 days. */
  strip?: { day: string; pct: number | null; state: State }[];
  lastOutage?: string | null;
  /** Outages in the probe history, newest first, at most OUTAGE_LIST long. */
  outages?: Outage[];
  /** How many more outages the history holds beyond `outages`. */
  outagesMore?: number;
  /** Runs of failed checks too brief to count as an outage (see OUTAGE_MIN_SEC). */
  blips?: number;
  /** The date the probe history starts, for "No outages since …". */
  outagesSince?: string;
  /** Why the app-vs-tunnel split is missing, when only it is. */
  outageCauseError?: string;
  /** Production's own health check over the last day (0..1), null when unknown. Separates
   *  "the app was down" from "the tunnel or the connection was". */
  localDay?: number | null;
}

export interface Meter { label: string; pct: number; value: string; sub: string; hint?: string; state: State }
export interface CapacityBlock { error?: string; meters?: Meter[] }

/** One slice of Notivelo's own storage footprint. Bytes null = the exporter gave no figure (a dash, never 0). */
export interface SpacePart {
  key: 'db' | 'uploads' | 'backups';
  label: string;
  bytes: number | null;
  /** Share of the footprint (the parts that have a figure), 0..100. Null when bytes is null. */
  share: number | null;
  sub: string;
  /** "growing ~2.1 MB/week", an estimate from the last 30 days; absent when the history is too short. */
  growth?: string;
}

export interface StorageBlock {
  parts: SpacePart[];
  /** db + uploads + backups, over the parts that have a figure. Null when none do. */
  total: number | null;
  /** True when a part is missing, so the total and shares are of what is known. */
  partial: boolean;
  /** (database + uploads) / active users over 30 days: an average, not a measurement. Null when not computable. */
  perUser: { bytes: number; users: number } | null;
  /** CT115's system disk, a separate pool that does not grow with users. */
  server: { used: number; size: number } | null;
  /** CT115's system disk, itemised: container images and the rest. Always two rows. */
  system: SystemRow[];
  hint: string;
}

/** One row of CT115's system disk. bytes null = no honest figure: the row shows `error`, never 0. */
export interface SystemRow {
  key: 'images' | 'other';
  label: string;
  bytes: number | null;
  sub: string;
  error?: string;
}

export interface Fault { text: string; state: State; /** opens the "more" section */ detail: boolean }

export interface NotiveloView {
  users: UsersBlock;
  uptime: UptimeBlock;
  capacity: CapacityBlock;
  storage: StorageBlock;
  faults: Fault[];
  /** Whether "more" starts open: true only when a fault lives in there. */
  open: boolean;
}

/** The prod copy of the public probe. Matched by label, never by hostname. */
const PUBLIC_PROD = 'probe_success{probe="public",instance!~".*staging.*"}';
/** CT115 as the Proxmox exporter names it. */
const GUEST = 'lxc/115';
/** node_exporter instance label of that guest */
const NODE = 'ct115-noteapp';
const WINDOWS: [string, number][] = [['24 hours', 86400], ['7 days', 7 * 86400], ['30 days', 30 * 86400]];

/**
 * A user's activity history, recovered from Prometheus.
 *
 * The exporter publishes each user's most recent edit as a timestamp. Read
 * back over a range, every distinct value is a real moment that user did
 * something — at the resolution of the range step (5 min), since several
 * edits inside one step collapse into the latest.
 */
export function moments(points: Point[], since: number): number[] {
  return [...new Set(points.map((p) => p.v))].filter((v) => v >= since).sort((a, b) => a - b);
}

/** Moments per local day, aligned with `days`. */
export function perDay(ms: number[], days: string[], tz: string): number[] {
  const at = new Map(days.map((d, i) => [d, i]));
  const out = days.map(() => 0);
  for (const m of ms) {
    const i = at.get(localParts(m, tz).day);
    if (i != null) out[i]! += 1;
  }
  return out;
}

/** Moments by weekday × local hour. */
export function heatmap(ms: number[], tz: string): number[][] {
  const out = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const m of ms) {
    const { dow, hour } = localParts(m, tz);
    if (dow >= 0) out[dow]![hour]! += 1;
  }
  return out;
}

/** Display name from the exporter's `user` label. Never an email. */
export function displayName(label: string | undefined): string {
  const s = (label ?? '').trim();
  if (!s) return 'Unnamed user';
  return s.includes('@') ? s.slice(0, s.indexOf('@')) : s;
}

/**
 * Accounts that exist only so app-store reviewers can sign in (Apple's App
 * Review, and the one made for the ChatGPT app review). They are not people
 * using Notivelo, so counting them inflates every number on the page and puts
 * them in the people list. Matched by the exporter's `user` label, exactly.
 *
 * They are left out of everything built from the per-user series — the
 * today/7d/30d counts, accounts, new signups, the people list, the activity
 * strips and the weekday × hour chart — and the page says how many were left
 * out, so the exclusion is visible rather than silent.
 */
export const EXCLUDED_USERS: readonly string[] = ['App Review', 'ChatGPT Review'];

export const isExcludedUser = (label: string | undefined): boolean =>
  EXCLUDED_USERS.includes(displayName(label));

/** "2 reviewer accounts not counted", or undefined when none were present. */
export function excludedNote(n: number): string | undefined {
  return n > 0 ? `${n} reviewer account${n === 1 ? '' : 's'} not counted` : undefined;
}

export interface UsersInput {
  now: number; tz: string;
  /** notivelo_active_users{env="prod"} */
  active: Got<Sample[]>;
  /** notivelo_users_total{env="prod"} */
  total: Got<Sample[]>;
  /** notivelo_user_created_seconds{env="prod"} */
  created: Got<Sample[]>;
  /** notivelo_user_last_active_seconds{env="prod"} */
  lastActive: Got<Sample[]>;
  /** notivelo_user_activity_7d{env="prod"} */
  events7d: Got<Sample[]>;
  /** notivelo_collector_up{env="prod"} */
  collectors: Got<Sample[]>;
  /** notivelo_collector_error_info{env="prod"}: why a collector is down. Optional. */
  collectorErrors?: Got<Sample[]>;
  /**
   * max(notivelo_sockets{env="prod",stat=~"users|connections"}): people connected
   * to the app right now, read from the app itself rather than its database. An
   * open app refreshes its session every ~15 min, so connected people while the
   * newest per-user timestamp is over 40 minutes old means the exporter is reading
   * a stale copy of the database. Optional; absent or failed = no such check.
   */
  connected?: Got<Sample[]>;
  /** notivelo_user_last_active_seconds{env="prod"} over 30 days */
  history: Got<Series[]>;
  /** notivelo_user_pages{env="prod"}: notes each person created (trash excluded). Optional. */
  userPages?: Got<Sample[]>;
  /** notivelo_user_tasks_open{env="prod"}. Optional. */
  userTasks?: Got<Sample[]>;
  /** notivelo_pages_total{env="prod"} (trash excluded) and notivelo_pages_trashed{env="prod"}. Optional. */
  pagesTotal?: Got<Sample[]>;
  pagesTrashed?: Got<Sample[]>;
  /** notivelo_pages_total{env="prod"} over 30 days. Optional. */
  pagesHistory?: Got<Point[]>;
  /**
   * notivelo_user_last_seen_seconds{env="prod"}: each user's latest session
   * refresh. An empty answer means the exporter does not publish it (yet) and
   * the page falls back to edits, saying so. A FAILED query is an error like
   * every other source. Omitted = treated as absent.
   */
  lastSeen?: Got<Sample[]>;
  /** notivelo_user_last_seen_seconds{env="prod"} over 30 days */
  seenHistory?: Got<Series[]>;
}

const DAY = 86400;

/** Collector names that read the app's database: `sqlite` until the Postgres cutover, then `postgres`. */
export const DB_COLLECTORS = ['postgres', 'pg', 'sqlite'] as const;
/** Quiet this long with the collector "up" and the user data is flagged as possibly frozen. */
export const STALE_AFTER = 12 * 3600;
/** With someone connected to the app, user data older than this (40 min) is stale; sessions refresh every ~15 min. */
export const CONNECTED_STALE_AFTER = 2400;
const CONNECTED = 'max(notivelo_sockets{env="prod",stat=~"users|connections"})';

/**
 * Production's database collector. During the move both may be published; a
 * working one wins, and a Postgres one over a SQLite one (the SQLite file is a
 * frozen rollback copy once the app is on Postgres).
 */
export function dbCollector(rows: Sample[]): Sample | undefined {
  const mine = rows.filter((r) => (DB_COLLECTORS as readonly string[]).includes(r.metric.collector ?? ''));
  const rank = (r: Sample) => (Number(r.value[1]) === 1 ? 0 : 10)
    + DB_COLLECTORS.indexOf(r.metric.collector as typeof DB_COLLECTORS[number]);
  return [...mine].sort((a, b) => rank(a) - rank(b))[0];
}

/** Which "active" window an instant falls in, against the same thresholds as the counts. */
function bucketOf(at: number | undefined, now: number): Person['when'] {
  if (at == null) return 'never';
  const age = now - at;
  return age < DAY ? 'today' : age < 7 * DAY ? 'week' : age < 30 * DAY ? 'month' : 'older';
}

/** today/7d/30d counts from per-person instants, so the counts and the list cannot disagree. */
export function activeCounts(at: (number | undefined)[], now: number): { day: number; week: number; month: number } {
  const n = (secs: number) => at.filter((t) => t != null && now - t < secs).length;
  return { day: n(DAY), week: n(7 * DAY), month: n(30 * DAY) };
}

/** Latest of two optional instants. */
const later = (a: number | undefined, b: number | undefined) =>
  a == null ? b : b == null ? a : Math.max(a, b);

export const SEEN_ABSENT_NOTE = "Readers aren't counted yet: the exporter doesn't publish last-seen data, "
  + 'so active still means created or edited something.';

/**
 * The Notes block. The headline is the exporter's live-page total (trash is
 * counted separately) minus the reviewer accounts' notes, so it agrees with the
 * per-person list. A failed per-person query is an error with its reason; an
 * absent one just means the exporter does not publish it, and rows show a dash.
 */
function notesBlock(input: UsersInput, people: Person[], rows: Sample[] | undefined,
  reviewerNotes: number): NotesBlock {
  const one = (x: Got<Sample[]> | undefined): number | null => {
    if (x == null || x instanceof Error) return null;
    const v = Number(x[0]?.value[1]);
    return x[0] && Number.isFinite(v) ? v : null;
  };
  const exporterTotal = one(input.pagesTotal);
  const total = exporterTotal == null ? null : Math.max(0, exporterTotal - reviewerNotes);
  const hist = input.pagesHistory instanceof Error ? undefined : input.pagesHistory;
  const pts = (hist ?? []).filter((p) => Number.isFinite(p.v));
  // Reviewer notes are taken off the whole history too, so the trend is the same population as the headline.
  const series = pts.map((p) => Math.max(0, p.v - reviewerNotes));
  const delta = series.length >= 3 && total != null ? total - series[0]! : null;
  const err = input.userPages instanceof Error
    ? `Per-person note counts unavailable (${input.userPages.message})` : undefined;
  return {
    error: err,
    total,
    trashed: one(input.pagesTrashed),
    delta,
    spark: series.length >= 3 ? series : null,
    perPerson: !!rows && rows.length > 0 && people.some((p) => p.notes != null),
  };
}

export function buildUsers(input: UsersInput): UsersBlock {
  const bad = failed(input.active, input.total, input.created, input.lastActive, input.events7d,
    input.collectors, input.lastSeen);
  if (bad) return { error: `Prometheus did not answer (${bad.message})` };
  // Reviewer accounts leave here, before anything is counted, listed or drawn.
  // Every number below is computed from these filtered per-user series; none
  // comes from an exporter aggregate, which would still include them.
  // `gone` counts only accounts that exist now (the instant series), so a
  // reviewer seen only in the 30-day history is not reported as left out.
  const gone = new Set<string>();
  type Labelled = { metric: Record<string, string> };
  const keep = <T extends Labelled>(x: Got<T[]> | undefined, count = true): Got<T[]> | undefined =>
    x == null || x instanceof Error ? x : x.filter((r) => {
      if (!isExcludedUser(r.metric.user)) return true;
      if (count) gone.add(displayName(r.metric.user));
      return false;
    });
  const i: UsersInput = {
    ...input,
    created: keep(input.created)!, lastActive: keep(input.lastActive)!, events7d: keep(input.events7d)!,
    lastSeen: keep(input.lastSeen),
    history: keep(input.history, false)!, seenHistory: keep(input.seenHistory, false),
  };
  // Notes. Counts are per person by display name, like everything else here;
  // reviewer accounts' notes are taken out of the total, not just the list.
  const okRows = (x: Got<Sample[]> | undefined): Sample[] | undefined =>
    x == null || x instanceof Error ? undefined : x;
  const countsOf = (rows: Sample[] | undefined) => {
    const m = new Map<string, number>();
    for (const r of rows ?? []) {
      const v = Number(r.value[1]);
      if (Number.isFinite(v) && !isExcludedUser(r.metric.user)) m.set(displayName(r.metric.user), v);
    }
    return m;
  };
  const reviewerNotes = (okRows(input.userPages) ?? []).filter((r) => isExcludedUser(r.metric.user))
    .reduce((a, r) => a + (Number(r.value[1]) || 0), 0);
  const noteRows = okRows(input.userPages);
  const notesBy = countsOf(noteRows);
  const tasksBy = countsOf(okRows(input.userTasks));
  // Present = at least one user has a last-seen value. Absent is expected until
  // the exporter ships it, and is said on the page rather than raised as a fault.
  const seenRows = ((i.lastSeen ?? []) as Sample[]).filter((s) => Number.isFinite(Number(s.value[1])));
  const basis: 'seen' | 'edits' = seenRows.length ? 'seen' : 'edits';
  const dbc = dbCollector(i.collectors as Sample[]);
  if (!dbc) {
    return { error: 'The Notivelo exporter is not reporting — no word from its database collector '
      + `(looked for ${DB_COLLECTORS.join(', ')})` };
  }
  if (Number(dbc.value[1]) !== 1) {
    const why = !i.collectorErrors || i.collectorErrors instanceof Error ? undefined
      : (i.collectorErrors as Sample[]).find((e) => e.metric.collector === dbc.metric.collector)?.metric.error;
    return { error: `The exporter cannot read production's database (${dbc.metric.collector} collector`
      + `${why ? `: ${why}` : ' is down'})` };
  }

  // The exporter's aggregates are checked for presence (on the edit basis its
  // windows are the sign it answered at all) but no number is taken from them.
  const win = index(i.active, 'window');
  const total = first(i.total);
  if (total == null || (basis === 'edits' && !['24h', '7d', '30d'].every((w) => win.has(w)))) {
    return { error: 'The exporter answered without user counts' };
  }

  // People: everyone with an account, keyed by name. The service account is
  // already excluded by the exporter (NOTIVELO_SERVICE_ACCOUNTS).
  const byName = new Map<string, { created?: number; last?: number; ev?: number; seen?: number }>();
  const put = (rows: Sample[], k: 'created' | 'last' | 'ev' | 'seen') => {
    for (const s of rows) {
      const v = Number(s.value[1]);
      if (!Number.isFinite(v)) continue;
      const n = displayName(s.metric.user);
      byName.set(n, { ...byName.get(n), [k]: v });
    }
  };
  put(i.created as Sample[], 'created');
  put(i.lastActive as Sample[], 'last');
  put(i.events7d as Sample[], 'ev');
  put(seenRows, 'seen');
  // On the seen basis a person's presence is the later of their last session
  // refresh and their last edit — an edit is presence too, and a user the
  // exporter has no last-seen value for still counts by their edits.
  const at = (u: { last?: number; seen?: number }) => (basis === 'seen' ? later(u.seen, u.last) : u.last);
  if (byName.size === 0 && total - gone.size > 0) {
    return { error: `The exporter reports ${n0(total - gone.size)} users but listed none of them` };
  }

  const now = i.now;
  const days = lastDays(now, i.tz, 14);
  const since30 = now - 30 * 86400;
  let heat: number[][] | null = null;
  let historyError: string | undefined;
  let historySince: string | undefined;
  const hist = new Map<string, number[]>();
  const histFail = failed(i.history, basis === 'seen' ? i.seenHistory : undefined);
  if (histFail) {
    historyError = `Activity history unavailable (${histFail.message})`;
  } else {
    const all: number[] = [];
    let earliest = Infinity;
    // Presence history only exists from the moment the exporter began
    // publishing last-seen. Before that, edits are the only record of presence
    // there is, so each person's moments are edits up to that point and
    // session refreshes after it.
    const seenSeries = basis === 'seen' ? (i.seenHistory as Series[] | undefined) ?? [] : [];
    const seenFrom = Math.min(Infinity, ...seenSeries.map((s) => s.points[0]?.t ?? Infinity));
    const add = (s: Series, keep: (m: number) => boolean) => {
      const ms = moments(s.points, since30).filter(keep);
      const n = displayName(s.metric.user);
      hist.set(n, [...(hist.get(n) ?? []), ...ms]);
      all.push(...ms);
      if (s.points[0]) earliest = Math.min(earliest, s.points[0].t);
    };
    for (const s of seenSeries) add(s, () => true);
    for (const s of i.history as Series[]) add(s, (m) => m < seenFrom);
    heat = heatmap(all, i.tz);
    if (earliest > since30 + 86400 && Number.isFinite(earliest)) historySince = shortDate(earliest, i.tz);
  }

  // Most recently active first; people never active at all last.
  const ordered = [...byName.entries()].sort(([an, a], [bn, b]) =>
    (at(b) ?? -1) - (at(a) ?? -1) || an.localeCompare(bn));
  const maxNotes = Math.max(0, ...notesBy.values());
  const people: Person[] = ordered.map(([name, u]) => {
    const t = at(u);
    const age = t == null ? Infinity : now - t;
    const notes = notesBy.get(name) ?? null;
    const bits = [
      basis === 'seen' ? (u.last != null ? `last edit ${ago(u.last, now)}` : 'no edits yet') : null,
      u.ev != null ? `${n0(u.ev)} edit${u.ev === 1 ? '' : 's'} this week` : null,
      u.created != null ? `joined ${shortDate(u.created, i.tz)}` : null,
    ].filter(Boolean);
    return {
      name,
      last: basis === 'seen' ? (t == null ? 'not seen yet' : `seen ${ago(t, now)}`)
        : (t == null ? 'no edits yet' : ago(t, now)),
      sub: bits.join(' · '),
      days: historyError ? null : perDay(hist.get(name) ?? [], days, i.tz),
      when: bucketOf(t, now),
      state: age < 7 * DAY ? 'ok' : 'idle',
      isNew: u.created != null && now - u.created < 7 * DAY,
      notes,
      tasks: tasksBy.get(name) ?? null,
      notesPct: notes == null ? null : (maxNotes > 0 ? (notes / maxNotes) * 100 : 0),
    };
  });
  const notes = input.userPages === undefined && input.pagesTotal === undefined ? undefined
    : notesBlock(input, people, noteRows, reviewerNotes);

  const createdAt = [...byName.values()].map((u) => u.created).filter((v): v is number => v != null);
  // The exporter's total still includes the excluded accounts. Accounts on the
  // page is the list itself; the exporter's figure is only a cross-check.
  const expected = total - gone.size;
  const newest = Math.max(-Infinity, ...[...byName.values()].flatMap((u) => [u.created, u.last, u.seen])
    .filter((v): v is number => v != null));
  const live = !i.connected || i.connected instanceof Error ? 0
    : Math.max(0, ...(i.connected as Sample[]).map((r) => Number(r.value[1]) || 0));
  const staleNote = !Number.isFinite(newest) ? undefined
    : live > 0 && now - newest > CONNECTED_STALE_AFTER
      ? `${n0(live)} ${live === 1 ? 'person is' : 'people are'} using Notivelo right now, but the newest activity in its user `
        + `data is ${ago(newest, now)}: the exporter is reading an old copy of the database, so these numbers are out of date`
      : now - newest > STALE_AFTER
        ? `The newest activity in Notivelo's user data is ${ago(newest, now)}. If people have used it since, `
          + 'the exporter is reading an old copy of the database and these numbers are out of date'
        : undefined;
  return {
    staleNote,
    basis,
    seenNote: basis === 'edits' ? SEEN_ABSENT_NOTE : undefined,
    // Per person on both bases, so the counts and the list cannot disagree.
    active: activeCounts([...byName.values()].map(at), now),
    total: byName.size,
    signups: {
      week: createdAt.filter((c) => now - c < 7 * 86400).length,
      month: createdAt.filter((c) => now - c < 30 * 86400).length,
    },
    people, notes, days, heat, historyError, historySince,
    excluded: gone.size,
    excludedNote: excludedNote(gone.size),
    countMismatch: expected === byName.size ? undefined
      : `The exporter counts ${n0(expected)} account${expected === 1 ? '' : 's'}`
        + `${gone.size ? ' (after reviewers)' : ''} but lists ${n0(byName.size)}`,
  };
}

export interface UptimeInput {
  now: number; tz: string;
  /** PUBLIC_PROD, instant */
  probe: Got<Sample[]>;
  /** notivelo_health_ok{env="prod"} */
  local: Got<Sample[]>;
  /** avg_over_time(notivelo_health_ok{env="prod"}[24h]) — the app's own view, from CT115 */
  local24?: Got<Sample[]>;
  /** avg_over_time(PUBLIC_PROD[w]) per window, in WINDOWS order */
  ratios: Got<Sample[]>[];
  /** avg_over_time(PUBLIC_PROD[5m]) over 30 days at a 5-minute step */
  fine: Got<Series[]>;
  /** avg_over_time(notivelo_health_ok{env="prod"}[5m]) over the same range and step */
  localFine?: Got<Series[]>;
}

const FINE_STEP = 300;
/**
 * The least failed time a run of failing buckets needs before it is listed as
 * an outage. The probe runs every 30s, so a 5-minute bucket holds ~10 checks
 * and its availability moves in steps of 0.1 (30s). Measured over the first 17
 * days of history (2026-11-13 → 11-30): 26 of 36 runs were one or two failed
 * checks (≤60s) with the app healthy throughout — a single timed-out request
 * through Cloudflare, not something a person would notice. Every run with three
 * or more failures (≥90s) was a real stretch. 75s sits between two and three
 * failed checks, clear of float noise on either side.
 *
 * The availability percentages still count every failed check; only the list
 * filters, and it says how many blips it left out.
 */
export const OUTAGE_MIN_SEC = 75;
/**
 * Failing runs separated by at most this many clean buckets are one outage. A
 * flapping tunnel (the 2026-11-29 incident: out, back for a few minutes, out
 * again) is one incident to the people using it, and whether its clean minutes
 * happen to fill a whole bucket is an accident of where the buckets fall.
 */
export const OUTAGE_BRIDGE = 1;
export const OUTAGE_LIST = 10;

const whenLocal = (epoch: number, tz: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(epoch * 1000));

/**
 * Outages from 5-minute availability buckets. Adjacent failing buckets (< 1)
 * merge into one run, as do runs separated by up to OUTAGE_BRIDGE clean
 * buckets. A gap in the data (no probe results at all) ends a run rather than
 * bridging it, since nothing is known about the gap. Runs with less than
 * OUTAGE_MIN_SEC of failed time are blips. Newest first.
 */
export function outagesOf(pts: Point[], local: Point[] | null, now: number, tz: string):
  { list: Outage[]; blips: number } {
  const runs: Point[][] = [];
  let cur: Point[] | null = null;
  let clean = 0;
  let prev: Point | null = null;
  for (const p of pts) {
    if (prev && p.t - prev.t > FINE_STEP) cur = null;   // a hole in the data
    prev = p;
    if (p.v < 1) {
      if (cur) cur.push(p);
      else { cur = [p]; runs.push(cur); }
      clean = 0;
    } else if (cur && ++clean > OUTAGE_BRIDGE) cur = null;
  }
  const at = new Map((local ?? []).map((p) => [p.t, p.v]));
  const last = pts[pts.length - 1];
  const list: Outage[] = [];
  let blips = 0;
  for (const r of runs) {
    const down = r.reduce((a, p) => a + (1 - p.v) * FINE_STEP, 0);
    if (down < OUTAGE_MIN_SEC) { blips += 1; continue; }
    // A bucket at t covers (t-300, t]. Failures in a partly-failed first
    // bucket are most likely at its end, so start that far back from t.
    const start = r[0]!.t - (1 - r[0]!.v) * FINE_STEP;
    const span = r[r.length - 1]!.t - start;
    const hs = r.map((p) => at.get(p.t));
    const cause = local == null || hs.some((v) => v == null) ? 'unknown'
      : hs.every((v) => v === 1) ? 'tunnel' : 'app';
    list.push({
      start, when: whenLocal(start, tz), duration: dur(Math.max(60, down)),
      span: span - down >= FINE_STEP ? `over ${dur(span)}` : undefined,
      cause, ongoing: r[r.length - 1] === last && now - last!.t < 2 * FINE_STEP,
    });
  }
  return { list: list.reverse(), blips };
}

export function buildUptime(i: UptimeInput): UptimeBlock {
  const bad = failed(i.probe, i.fine, ...i.ratios);
  if (bad) return { error: `Prometheus did not answer (${bad.message})` };
  const up = first(i.probe);
  if (up == null) return { error: 'No public probe result for production — the blackbox probe is not reporting' };
  const localV = first(i.local instanceof Error ? [] : i.local);
  const pts = (i.fine as Series[])[0]?.points ?? [];

  const windows: UptimeWindow[] = WINDOWS.map(([label, secs], k) => {
    const r = first(i.ratios[k] as Sample[]);
    const inWin = pts.filter((p) => p.t > i.now - secs);
    const downSec = inWin.reduce((a, p) => a + (1 - p.v) * FINE_STEP, 0);
    const covered = inWin.length * FINE_STEP;
    return {
      label,
      pct: r == null ? null : pct(r),
      down: r == null ? null : downSec < 60 ? 'no downtime' : `${dur(downSec)} down`,
      partial: covered && covered < secs * 0.95 && inWin[0]
        ? `since ${shortDate(inWin[0].t, i.tz)}` : undefined,
      state: r == null ? 'idle' : r >= 0.999 ? 'ok' : r >= 0.99 ? 'warn' : 'bad',
    };
  });

  // Daily strip. Each fine point is a 5-minute availability; a day is their mean.
  const days = lastDays(i.now, i.tz, 30);
  const sum = new Map<string, [number, number]>();
  for (const p of pts) {
    const d = localParts(p.t, i.tz).day;
    const [a, n] = sum.get(d) ?? [0, 0];
    sum.set(d, [a + p.v, n + 1]);
  }
  const strip = days.map((day) => {
    const s = sum.get(day);
    const v = s ? s[0] / s[1] : null;
    return { day, pct: v, state: (v == null ? 'idle' : v >= 0.999 ? 'ok' : v >= 0.99 ? 'warn' : 'bad') as State };
  });


  const lf = i.localFine;
  const localPts = lf == null || lf instanceof Error ? null : (lf[0]?.points ?? []);
  const { list, blips } = outagesOf(pts, localPts, i.now, i.tz);
  // Same definition as the list, so the summary never names a blip the list left out.
  const lastOutage = list[0]
    ? (list[0].ongoing ? `Outage ongoing since ${ago(list[0].start, i.now).replace(' ago', '')}`
      : `Last outage ${ago(list[0].start, i.now)}, about ${list[0].duration}`)
    : null;
  const l24 = i.local24 == null || i.local24 instanceof Error ? null : first(i.local24);
  return {
    up: up === 1, local: localV == null ? null : localV === 1, localDay: l24, windows, strip, lastOutage,
    outages: list.slice(0, OUTAGE_LIST), outagesMore: Math.max(0, list.length - OUTAGE_LIST), blips,
    outagesSince: pts[0] ? shortDate(pts[0].t, i.tz) : undefined,
    outageCauseError: lf instanceof Error ? `App health history unavailable (${lf.message})` : undefined,
  };
}

export interface CapacityInput {
  /** {id=GUEST} for pve_up, pve_cpu_usage_ratio, pve_cpu_usage_limit, pve_memory_*, pve_disk_* */
  now: Got<Sample[]>;
  /** max_over_time(pve_cpu_usage_ratio{id=GUEST}[24h]) */
  cpuPeak: Got<Sample[]>;
  /** max_over_time(pve_memory_usage_bytes{id=GUEST}[24h]) */
  memPeak: Got<Sample[]>;
  /** node_memory_MemAvailable_bytes{instance=NODE}: memory free without swapping, cache excluded */
  avail?: Got<Sample[]>;
  /** max_over_time((MemTotal - MemAvailable){instance=NODE}[24h:5m]): peak real use */
  realPeak?: Got<Sample[]>;
}

function gib(v: number): string {
  return v >= 1024 ** 3 ? `${(v / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(v / 1024 ** 2)} MiB`;
}

export function buildCapacity(i: CapacityInput): CapacityBlock {
  const bad = failed(i.now, i.cpuPeak, i.memPeak);
  if (bad) return { error: `Prometheus did not answer (${bad.message})` };
  const m = new Map<string, number>();
  for (const s of i.now as Sample[]) {
    const v = Number(s.value[1]);
    if (s.metric.__name__ && Number.isFinite(v)) m.set(s.metric.__name__, v);
  }
  const need = ['pve_cpu_usage_ratio', 'pve_memory_usage_bytes', 'pve_memory_size_bytes',
                'pve_disk_usage_bytes', 'pve_disk_size_bytes'];
  const missing = need.filter((k) => !m.has(k));
  if (missing.length) return { error: `The Proxmox exporter has no ${missing.join(', ')} for CT115` };
  if (m.get('pve_up') === 0) return { error: 'Proxmox reports CT115 as stopped' };

  const cpu = m.get('pve_cpu_usage_ratio')! * 100;
  const cores = m.get('pve_cpu_usage_limit');
  const cpuPeak = first(i.cpuPeak);
  const mem = m.get('pve_memory_usage_bytes')!;
  const memSize = m.get('pve_memory_size_bytes')!;
  const memPeak = first(i.memPeak);
  const disk = m.get('pve_disk_usage_bytes')!;
  const diskSize = m.get('pve_disk_size_bytes')!;
  // pve's figure is the cgroup's memory.current, page cache included. When the node
  // exporter answers, real use is size - MemAvailable and the cache is shown apart.
  const avail = i.avail instanceof Error || i.avail == null ? null : first(i.avail);
  const real = avail != null && memSize ? Math.min(memSize, Math.max(0, memSize - avail)) : null;
  const realPeak = i.realPeak instanceof Error || i.realPeak == null ? null : first(i.realPeak);
  const memShown = real ?? mem;
  const memPct = memSize ? (memShown / memSize) * 100 : 0;
  const diskPct = diskSize ? (disk / diskSize) * 100 : 0;
  return {
    meters: [
      {
        label: 'CPU', pct: cpu, value: `${n1(cpu)}%`,
        sub: [cores ? `of ${n0(cores)} cores` : null,
              cpuPeak != null ? `peak ${n1(cpuPeak * 100)}% today` : null].filter(Boolean).join(' · '),
        state: level(cpu, 70, 90),
      },
      {
        label: 'Memory', pct: memPct, value: `${gib(memShown)}`,
        sub: real != null
          ? `in use, of ${gib(memSize)} · ${gib(memSize - real)} available`
            + (realPeak != null ? ` · peak ${gib(realPeak)}` : '')
          : `incl. cache, of ${gib(memSize)} · ${gib(memSize - mem)} free`
            + (memPeak != null ? ` · peak ${gib(memPeak)}` : ''),
        hint: real != null
          ? `Server cache included: ${gib(mem)} of ${gib(memSize)}. The cache is reclaimable, so it does not count towards the state.`
          : 'Includes reclaimable page cache; the exact figure was not available, so this over-states real use.',
        state: level(memPct, 80, 90),
      },
      {
        label: 'Server disk', pct: diskPct, value: `${gib(disk)}`,
        sub: `used of ${gib(diskSize)} · ${gib(diskSize - disk)} free`,
        hint: 'The server\'s own system disk. Backups and uploads are on a separate pool.',
        state: level(diskPct, 80, 90),
      },
    ],
  };
}

export interface StorageInput {
  /** Current sizes in bytes, null when the exporter has none. */
  db: number | null;
  uploads: number | null;
  files: number | null;
  /** Uploads by type, e.g. image, application. */
  byType: Got<Sample[]> | undefined;
  /** notivelo_backup_bytes{tier} and notivelo_backup_count{tier}. */
  backupBytes: Got<Sample[]> | undefined;
  backupCount: Got<Sample[]> | undefined;
  dbHistory: Point[];
  uploadsHistory: Point[];
  /** Active users over 30 days (People, reviewers excluded), null when unknown. */
  activeUsers: number | null;
  server: { used: number; size: number } | null;
  /** ct115_docker_images_{total,reclaimable}_bytes and the textfile's mtime (see docs/ops/ct115-docker-df.md). */
  docker?: Got<Sample[]>;
  dockerMtime?: Got<Sample[]>;
  /** Seconds now, for the freshness check. */
  now?: number;
}

/** The root cron on CT115 rewrites the file every 15 min; older than this is a dead job, not data. */
export const DOCKER_DF_MAX_AGE = 3600;

export const STORAGE_HINT = 'The database and uploads grow with what people write and attach. Backups keep 14 daily '
  + 'and 8 weekly copies of both, so they multiply that growth. The server\'s system disk and its '
  + 'program images stay put as users are added.';

/** An estimate, only when 30-day history spans at least a week: bytes added per week, as text. */
export function growthText(points: Point[]): string | undefined {
  const pts = points.filter((p) => Number.isFinite(p.v));
  if (pts.length < 3) return undefined;
  const span = (pts[pts.length - 1]!.t - pts[0]!.t) / 86400;
  if (span < 7) return undefined;
  const perWeek = ((pts[pts.length - 1]!.v - pts[0]!.v) / span) * 7;
  if (Math.abs(perWeek) < 1e4) return 'about flat over the last 30 days';
  return `${perWeek > 0 ? 'growing' : 'shrinking'} ~${bytes(Math.abs(perWeek))}/week (estimate, last 30 days)`;
}

/**
 * CT115's system disk, itemised: container images (from `docker system df`, written to a
 * node-exporter textfile by a root cron on CT115) and Other = used minus every listed row
 * that lives on that disk (database, uploads, images). Backups are on a separate disk.
 * Missing/stale data gives an explicit error row, never a zero.
 */
export function buildSystemRows(i: StorageInput): SystemRow[] {
  const err = (key: 'images' | 'other', label: string, error: string): SystemRow =>
    ({ key, label, bytes: null, sub: error, error });
  let images: SystemRow;
  let imgBytes: number | null = null;
  const d = i.docker;
  const metric = (name: string): number | null => {
    if (!d || d instanceof Error) return null;
    const r = d.find((x) => x.metric.__name__ === name);
    const v = r ? Number(r.value[1]) : NaN;
    return Number.isFinite(v) ? v : null;
  };
  const mt = i.dockerMtime && !(i.dockerMtime instanceof Error) && i.dockerMtime.length
    ? Number(i.dockerMtime[0]!.value[1]) : null;
  if (d instanceof Error) images = err('images', 'Container images', `Unavailable: Prometheus ${d.message}`);
  else if (metric('ct115_docker_images_total_bytes') == null) {
    images = err('images', 'Container images', 'Unavailable: no docker figure from CT115 (the root job that writes it is not reporting)');
  } else if (i.now != null && (mt == null || i.now - mt > DOCKER_DF_MAX_AGE)) {
    images = err('images', 'Container images', mt == null
      ? 'Unavailable: cannot tell how old the docker figure is'
      : `Unavailable: the docker figure on CT115 is ${dur(i.now - mt)} old, so it is not trusted`);
  } else {
    imgBytes = metric('ct115_docker_images_total_bytes');
    const rec = metric('ct115_docker_images_reclaimable_bytes');
    images = {
      key: 'images', label: 'Container images', bytes: imgBytes,
      sub: `${rec == null ? 'reclaimable: no figure' : `${bytes(rec)} reclaimable`} · docker system df (containerd image store)`,
    };
  }
  let other: SystemRow;
  if (!i.server) other = err('other', 'Other / system', 'Unavailable: no used-space figure for CT115 from Proxmox');
  else if (imgBytes == null) other = err('other', 'Other / system', 'Unavailable: needs the container images figure');
  else {
    const left = i.server.used - imgBytes - (i.db ?? 0) - (i.uploads ?? 0);
    const unk = [i.db == null ? 'database' : null, i.uploads == null ? 'uploads' : null].filter(Boolean);
    if (left < 0) {
      other = err('other', 'Other / system', `Unavailable: the listed rows add up to more than the ${bytes(i.server.used)} used (image sizes can overlap)`);
    } else {
      other = {
        key: 'other', label: 'Other / system', bytes: left,
        sub: `used ${bytes(i.server.used)} minus the rows above: /usr, journal, /var/log, packages${
          unk.length ? ` (and the ${unk.join(' and ')}, which have no figure)` : ''}`,
      };
    }
  }
  return [images, other];
}

export function buildStorage(i: StorageInput): StorageBlock {
  const sum = (x: Got<Sample[]> | undefined): number | null => {
    if (x == null || x instanceof Error || !x.length) return null;
    return x.reduce((a, r) => a + (Number(r.value[1]) || 0), 0);
  };
  const bBytes = sum(i.backupBytes);
  const tiers = (x: Got<Sample[]> | undefined) => (x == null || x instanceof Error ? [] : x)
    .filter((r) => Number.isFinite(Number(r.value[1])))
    .map((r) => `${n0(Number(r.value[1]))} ${r.metric.tier ?? 'kept'}`);
  const types = i.byType == null || i.byType instanceof Error ? [] : [...i.byType]
    .filter((r) => r.metric.type && Number(r.value[1]) > 0)
    .sort((a, b) => Number(b.value[1]) - Number(a.value[1]))
    .slice(0, 2).map((r) => `${r.metric.type} ${bytes(Number(r.value[1]))}`);
  const raw: Omit<SpacePart, 'share'>[] = [
    { key: 'db', label: 'Database', bytes: i.db, sub: 'notes, tasks and edit history',
      growth: growthText(i.dbHistory) },
    { key: 'uploads', label: 'Uploads', bytes: i.uploads,
      sub: [i.files != null ? `${n0(i.files)} file${i.files === 1 ? '' : 's'}` : null, ...types].filter(Boolean).join(' · ')
        || 'attachments', growth: growthText(i.uploadsHistory) },
    { key: 'backups', label: 'Backups', bytes: bBytes,
      sub: `${tiers(i.backupCount).join(' + ') || 'copies'} kept · on a separate disk` },
  ];
  const known = raw.filter((p) => p.bytes != null).reduce((a, p) => a + p.bytes!, 0);
  const anyKnown = raw.some((p) => p.bytes != null);
  const parts: SpacePart[] = raw.map((p) => ({
    ...p, share: p.bytes == null || known <= 0 ? null : (p.bytes / known) * 100,
  }));
  const content = i.db != null && i.uploads != null ? i.db + i.uploads : null;
  return {
    parts,
    total: anyKnown ? known : null,
    partial: raw.some((p) => p.bytes == null),
    perUser: content != null && i.activeUsers != null && i.activeUsers > 0
      ? { bytes: content / i.activeUsers, users: i.activeUsers } : null,
    server: i.server,
    system: buildSystemRows(i),
    hint: STORAGE_HINT,
  };
}

export interface FaultInput {
  users: UsersBlock; uptime: UptimeBlock; capacity: CapacityBlock;
  health: Map<string, number>;
  containers: Got<Sample[]>;
  collectors: Got<Sample[]>;
  backupAt: number | null;
  errors24h: number | null;
  p95: number | null;
  now: number;
}

export function faultsOf(i: FaultInput): Fault[] {
  const out: Fault[] = [];
  const f = (text: string, state: State, detail = false) => out.push({ text, state, detail });

  if (i.uptime.error) f(`Uptime unavailable: ${i.uptime.error}`, 'bad');
  else if (i.uptime.up === false) {
    f(i.uptime.local
      ? 'Production is not answering from the internet, but it answers on CT115 — the tunnel or the connection is the likely break'
      : 'Production is not answering', 'bad', true);
  } else if (i.uptime.local === false) {
    f("Production's own health check on CT115 is failing", 'bad', true);
  }
  const day = i.uptime.windows?.[0];
  if (day && day.state !== 'ok' && day.pct != null) {
    f(`Production was unreachable from the internet for ${day.down?.replace(' down', '')} in the last 24 hours`
      + (i.uptime.localDay === 1 ? ' — the app stayed healthy on CT115 throughout, so the break was the tunnel or the connection'
        : ''), day.state);
  }
  if (i.users.error) f(`User data unavailable: ${i.users.error}`, 'bad', true);
  else if (i.users.historyError) f(i.users.historyError, 'warn');
  if (i.users.countMismatch) f(i.users.countMismatch, 'warn');
  if (i.users.staleNote) f(i.users.staleNote, 'warn');
  if (i.capacity.error) f(`Capacity unavailable: ${i.capacity.error}`, 'warn');
  for (const m of i.capacity.meters ?? []) {
    if (m.state === 'warn' || m.state === 'bad') f(`${m.label} on CT115 is at ${Math.round(m.pct)}%`, m.state);
  }

  if (!i.health.has('staging')) f('Staging is not reporting', 'warn', true);
  else if (i.health.get('staging') !== 1) f('Staging is down', 'warn', true);
  if (!(i.containers instanceof Error)) {
    for (const c of i.containers) {
      if (Number(c.value[1]) !== 1) f(`Container ${c.metric.container ?? '?'} is stopped`, 'warn', true);
    }
  }
  if (!(i.collectors instanceof Error)) {
    const down = i.collectors.filter((c) => Number(c.value[1]) !== 1);
    if (down.length) {
      f(`Exporter collector${down.length > 1 ? 's' : ''} failing: `
        + down.map((c) => `${c.metric.env}/${c.metric.collector}`).join(', '), 'warn', true);
    }
  }
  if (i.backupAt == null) f('No production backup is being reported', 'warn', true);
  else if (i.now - i.backupAt > 172800) f(`Last production backup was ${ago(i.backupAt, i.now)}`, 'warn', true);
  if (i.errors24h != null && i.errors24h > 0) {
    f(`${n0(i.errors24h)} server error${i.errors24h === 1 ? '' : 's'} (5xx) in the last day`, 'warn', true);
  }
  if (i.p95 != null && i.p95 >= 1000) f(`Slow responses: p95 is ${n0(i.p95)} ms`, 'warn', true);
  return out;
}

/** The page's footnote: what "active" means on this payload, and where uptime comes from. */
export function notiveloNote(basis: UsersBlock['basis']): string {
  return (basis === 'seen'
    ? 'Active means opened the app: the later of the last session refresh (about every 15 minutes '
      + 'while it is open) and the last edit. '
    : 'Active means created or edited something; opening the app without editing is not counted yet. ')
    + 'Uptime is the public health probe from CT116 through Cloudflare, so tunnel and internet outages '
    + `count. A listed outage is ${Math.ceil(OUTAGE_MIN_SEC / 30)} or more failed checks (30 seconds apart) `
    + 'close together; shorter blips count toward the percentages but are not listed. '
    + 'Capacity is CT115 as Proxmox sees it, and every figure comes from Prometheus.';
}

const REQ_RATE = 'sum(rate(notivelo_requests_total{env="prod"}[10m])) * 60';

async function notiveloCard(): Promise<AppCard> {
  const [probe, week, active, total, created, lastActive, events7d, collectors, version, spark, lastSeen, collectorErrors, connected, userPages, pagesTotal] =
    await Promise.all([
      settle(instant(PUBLIC_PROD)),
      settle(instant(`avg_over_time(${PUBLIC_PROD}[7d])`)),
      settle(instant('notivelo_active_users{env="prod"}')),
      settle(instant('notivelo_users_total{env="prod"}')),
      settle(instant('notivelo_user_created_seconds{env="prod"}')),
      settle(instant('notivelo_user_last_active_seconds{env="prod"}')),
      settle(instant('notivelo_user_activity_7d{env="prod"}')),
      settle(instant('notivelo_collector_up{env="prod"}')),
      settle(instant('notivelo_build_info{env="prod"}')),
      settle(range(REQ_RATE, 24, 900)),
      settle(instant('notivelo_user_last_seen_seconds{env="prod"}')),
      settle(instant('notivelo_collector_error_info{env="prod"}')),
      settle(instant(CONNECTED)),
      settle(instant('notivelo_user_pages{env="prod"}')),
      settle(instant('notivelo_pages_total{env="prod"}')),
    ]);
  const up = first(probe);
  const w = first(week);
  // The same builder as the detail page, without the 30-day history the card
  // does not draw — so the card's counts are the page's counts, reviewer
  // accounts excluded, by construction.
  const u = buildUsers({
    now: Date.now() / 1000, tz: env.tz, active, total, created, lastActive, events7d, collectors,
    collectorErrors, connected, history: [], lastSeen, seenHistory: [], userPages, pagesTotal,
  });
  const usersOk = !u.error && u.active != null && u.total != null;
  const stale = usersOk && !!u.staleNote;
  const ver = version instanceof Error ? undefined : version[0]?.metric.version;
  return {
    key: 'notivelo', name: 'Notivelo', icon: 'description',
    value: up == null ? 'Unknown' : up === 1 ? 'Up' : 'Down',
    unit: w != null ? `${pct(w)}% this week` : (ver ? `on ${ver}` : undefined),
    state: up == null ? 'bad' : up !== 1 ? 'bad' : !usersOk || stale ? 'warn' : 'ok',
    sub: stale ? 'User data may be out of date — the exporter looks frozen'
      : usersOk
      ? `${n0(u.active!.day)} active today · ${n0(u.active!.week)} this week · ${n0(u.total!)} users`
        + (u.notes?.total != null ? ` · ${n0(u.notes.total)} notes` : '')
      : `User data unavailable${u.error ? ` — ${u.error}` : ''}`,
    spark: spark instanceof Error ? undefined : thin(spark),
  };
}

async function notiveloDetail(): Promise<AppDetail> {
  const now = Date.now() / 1000;
  const tz = env.tz;
  const q = (query: string) => settle(instant(query));
  const [
    [active, total, created, lastActive, events7d, prodCollectors, history, lastSeen, seenHistory, collectorErrors, connected,
      userPages, userTasks, pagesTotal, pagesTrashed, pagesHistory],
    [probe, localHealth, local24, r24, r7, r30, fine, localFine],
    [guest, cpuPeak, memPeak, avail, realPeak, docker, dockerMtime],
    [health, users, verified, sessions, pages, notebooks, trashed, tasks, comments,
      workspaces, teams, versions, dbBytes, filesBytes, filesTotal, backupBytes, backupAge,
      backupCount, latency, sockets, uptimeSec, build, collectors, containers, statuses,
      backupTotals, byType],
    [reqSeries, latSeries, dbSeries, filesSeries],
  ] = await Promise.all([
    Promise.all([
      q('notivelo_active_users{env="prod"}'),
      q('notivelo_users_total{env="prod"}'),
      q('notivelo_user_created_seconds{env="prod"}'),
      q('notivelo_user_last_active_seconds{env="prod"}'),
      q('notivelo_user_activity_7d{env="prod"}'),
      q('notivelo_collector_up{env="prod"}'),
      settle(rangeAll('notivelo_user_last_active_seconds{env="prod"}', 30 * 86400, 300)),
      q('notivelo_user_last_seen_seconds{env="prod"}'),
      settle(rangeAll('notivelo_user_last_seen_seconds{env="prod"}', 30 * 86400, 300)),
      q('notivelo_collector_error_info{env="prod"}'),
      q(CONNECTED),
      q('notivelo_user_pages{env="prod"}'),
      q('notivelo_user_tasks_open{env="prod"}'),
      q('notivelo_pages_total{env="prod"}'),
      q('notivelo_pages_trashed{env="prod"}'),
      settle(range('notivelo_pages_total{env="prod"}', 24 * 30, 21600)),
    ] as const),
    Promise.all([
      q(PUBLIC_PROD),
      q('notivelo_health_ok{env="prod"}'),
      q('avg_over_time(notivelo_health_ok{env="prod"}[24h])'),
      q(`avg_over_time(${PUBLIC_PROD}[${WINDOWS[0]![1]}s])`),
      q(`avg_over_time(${PUBLIC_PROD}[${WINDOWS[1]![1]}s])`),
      q(`avg_over_time(${PUBLIC_PROD}[${WINDOWS[2]![1]}s])`),
      settle(rangeAll(`avg_over_time(${PUBLIC_PROD}[5m])`, 30 * 86400, FINE_STEP, true)),
      settle(rangeAll('avg_over_time(notivelo_health_ok{env="prod"}[5m])', 30 * 86400, FINE_STEP, true)),
    ] as const),
    Promise.all([
      q(`{job="pve",id="${GUEST}",__name__=~"pve_up|pve_cpu_usage_ratio|pve_cpu_usage_limit`
        + `|pve_memory_usage_bytes|pve_memory_size_bytes|pve_disk_usage_bytes|pve_disk_size_bytes"}`),
      q(`max_over_time(pve_cpu_usage_ratio{id="${GUEST}"}[24h])`),
      q(`max_over_time(pve_memory_usage_bytes{id="${GUEST}"}[24h])`),
      q(`node_memory_MemAvailable_bytes{instance="${NODE}"}`),
      q(`max_over_time((node_memory_MemTotal_bytes{instance="${NODE}"} - node_memory_MemAvailable_bytes{instance="${NODE}"})[24h:5m])`),
      q(`{instance="${NODE}",__name__=~"ct115_docker_images_(total|reclaimable)_bytes"}`),
      q(`node_textfile_mtime_seconds{instance="${NODE}",file=~".*docker_df[.]prom"}`),
    ] as const),
    Promise.all([
      'notivelo_health_ok', 'notivelo_users_total', 'notivelo_users_verified_total',
      'notivelo_sessions_active', 'notivelo_pages_total', 'notivelo_notebooks_total',
      'notivelo_pages_trashed', 'notivelo_tasks', 'notivelo_comments_total',
      'notivelo_workspaces_total', 'notivelo_teams_total', 'notivelo_page_versions_total',
      'sum by (env) (notivelo_db_size_bytes) or sum by (env) (notivelo_db_file_bytes)', 'notivelo_files_bytes', 'notivelo_files_total',
      'notivelo_backup_last_bytes', 'notivelo_backup_last_seconds', 'notivelo_backup_count',
      'notivelo_request_latency_ms', 'notivelo_sockets', 'notivelo_process_uptime_seconds',
      'notivelo_build_info', 'notivelo_collector_up', 'notivelo_container_running',
      'sum by (status) (increase(notivelo_requests_by_status_total{env="prod"}[24h]))',
      'notivelo_backup_bytes{env="prod"}', 'notivelo_files_by_type_bytes{env="prod"}',
    ].map(q)),
    Promise.all([
      settle(range(REQ_RATE, 24, 900)),
      settle(range('notivelo_request_latency_ms{env="prod",stat="p95"}', 24, 900)),
      settle(range('sum by (env) (notivelo_db_size_bytes{env="prod"}) or sum by (env) (notivelo_db_file_bytes{env="prod"})', 24 * 30, 21600)),
      settle(range('notivelo_files_bytes{env="prod"}', 24 * 30, 21600)),
    ] as const),
  ]);
  const pts = (x: Got<Point[]>): Point[] => (x instanceof Error ? [] : x);

  const usersB = buildUsers({
    now, tz, active, total, created, lastActive, events7d, collectors: prodCollectors, collectorErrors, connected, history,
    lastSeen, seenHistory, userPages, userTasks, pagesTotal, pagesTrashed, pagesHistory,
  });
  const uptimeB = buildUptime({
    now, tz, probe, local: localHealth, local24, ratios: [r24, r7, r30], fine, localFine,
  });
  const capacityB = buildCapacity({ now: guest, cpuPeak, memPeak, avail, realPeak });

  const gm = new Map<string, number>();
  if (!(guest instanceof Error)) {
    for (const r of guest) if (r.metric.__name__) gm.set(r.metric.__name__, Number(r.value[1]));
  }
  const server = gm.has('pve_disk_usage_bytes') && gm.has('pve_disk_size_bytes')
    ? { used: gm.get('pve_disk_usage_bytes')!, size: gm.get('pve_disk_size_bytes')! } : null;
  const H = index(health!);
  const U = index(users!);
  const lat = index2(latency!, 'env', 'stat');
  const sock = index2(sockets!, 'env', 'stat');
  const T = index2(tasks!, 'env', 'status');
  const g = (rows: Got<Sample[]> | undefined, e = 'prod') => index(rows ?? []).get(e) ?? null;
  const st = statuses!;
  const errors24h = st instanceof Error ? null
    : st.filter((s) => (s.metric.status ?? '').startsWith('5')).reduce((a, s) => a + Number(s.value[1] || 0), 0);
  const allReq = st instanceof Error ? null : st.reduce((a, s) => a + Number(s.value[1] || 0), 0);
  const p95 = lat.get('prod|p95') ?? null;
  const backupAt = g(backupAge);

  const storageB = buildStorage({
    db: g(dbBytes), uploads: g(filesBytes), files: g(filesTotal), byType: byType!,
    backupBytes: backupTotals!, backupCount: backupCount!,
    dbHistory: pts(dbSeries), uploadsHistory: pts(filesSeries),
    activeUsers: usersB.error ? null : usersB.active?.month ?? null, server,
    docker: docker!, dockerMtime: dockerMtime!, now,
  });

  const faults = faultsOf({
    users: usersB, uptime: uptimeB, capacity: capacityB, health: H,
    containers: containers!, collectors: collectors!,
    backupAt, errors24h, p95, now,
  });

  const ver = (e: string) => (build instanceof Error || !build ? null
    : build!.find((r) => r.metric.env === e)?.metric.version ?? null);

  // ---- the "more" section: environments and the deeper metrics ----
  // Production's user count is the People list's, reviewers excluded; the
  // exporter's notivelo_users_total would still include them. Staging has no
  // per-user series here, so it keeps the exporter's figure.
  const userCount = (e: string): number | null =>
    e === 'prod' ? (usersB.error ? null : usersB.total ?? null) : U.get(e) ?? null;
  // Sessions and verified users exist only as exporter aggregates, with no
  // per-user series to subtract from, so they still include reviewer accounts
  // and say so rather than pass as the same population as People.
  const incl = usersB.excluded ? ' (incl. reviewers)' : '';
  const envRows: Row[] = ['prod', 'staging'].map((e) => {
    const h = H.get(e);
    const u = index(uptimeSec!).get(e);
    return {
      name: e === 'prod' ? 'Production' : 'Staging',
      value: h == null ? 'not reporting' : h === 1 ? 'up' : 'down',
      sub: [ver(e) ? `build ${ver(e)}` : null, u != null ? `up ${dur(u)}` : null,
            userCount(e) != null ? `${n0(userCount(e)!)} users` : null].filter(Boolean).join(' · '),
      state: h === 1 ? 'ok' : h == null ? 'warn' : 'bad',
    };
  });
  if (containers && !(containers instanceof Error)) {
    for (const c of containers) {
      const ok = Number(c.value[1]) === 1;
      envRows.push({ name: c.metric.container ?? '?', value: ok ? 'running' : 'stopped',
        sub: 'container', state: ok ? 'ok' : 'bad' });
    }
  }
  const down = collectors instanceof Error || !collectors ? [] : collectors.filter((c) => Number(c.value[1]) !== 1);
  const nColl = collectors instanceof Error || !collectors ? null : collectors.length;

  const stats: Stat[] = [
    { label: 'Sessions', value: c0(g(sessions)), sub: `${c0(g(verified))} verified users${incl}` },
    { label: 'Notes', value: c0(usersB.notes?.total ?? g(pages)), sub: `${c0(g(notebooks))} notebooks` },
    { label: 'p95 latency', value: p95 == null ? dash : n0(p95), unit: 'ms', state: level(p95, 300, 1000) },
    { label: '5xx today', value: c0(errors24h), sub: allReq ? `of ${n0(allReq)} requests` : undefined,
      state: errors24h == null ? 'idle' : errors24h > 0 ? 'warn' : 'ok' },
  ];
  const charts: Chart[] = [
    { label: 'Requests', unit: '/min', points: pts(reqSeries) },
    { label: 'p95 latency', unit: 'ms', points: pts(latSeries), state: level(p95, 300, 1000) },
    { label: 'Database', unit: 'MB', points: pts(dbSeries).map((p) => ({ t: p.t, v: p.v / 1e6 })) },
  ];
  const rows: Row[] = [
    { name: 'Environments', value: '', head: true },
    ...envRows,
    { name: 'Content', value: '', head: true },
    { name: 'Notes', value: c0(usersB.notes?.total ?? g(pages)),
      sub: `${c0(g(trashed))} in the trash · ${c0(g(versions))} versions` },
    { name: 'Tasks', value: c0(T.get('prod|open')), sub: `open · ${c0(T.get('prod|done'))} done` },
    { name: 'Workspaces', value: c0(g(workspaces)), sub: `${c0(g(teams))} teams` },
    { name: 'Comments', value: c0(g(comments)) },
    { name: 'Storage', value: '', head: true },
    { name: 'Database', value: g(dbBytes) == null ? dash : bytes(g(dbBytes)!),
      sub: g(dbBytes, 'staging') != null ? `staging ${bytes(g(dbBytes, 'staging')!)}` : undefined },
    { name: 'Uploads', value: g(filesBytes) == null ? dash : bytes(g(filesBytes)!),
      sub: `${c0(g(filesTotal))} files` },
    {
      name: 'Last backup', value: backupAt == null ? dash : ago(backupAt, now),
      sub: [g(backupBytes) != null ? bytes(g(backupBytes)!) : null,
            backupCount instanceof Error || !backupCount?.length ? null
              : `${n0(backupCount.reduce((t, r) => t + (Number(r.value[1]) || 0), 0))} kept`].filter(Boolean).join(' · '),
      state: backupAt == null ? 'warn' : now - backupAt > 172800 ? 'warn' : 'ok',
    },
    { name: 'Live now', value: '', head: true },
    { name: 'Collaboration sockets', value: c0(sock.get('prod|connections')),
      sub: `${c0(sock.get('prod|openPages'))} pages open` },
    { name: 'Exporter collectors',
      value: nColl == null ? dash : `${nColl - down.length}/${nColl}`,
      sub: nColl == null ? 'unavailable'
        : down.length ? down.map((c) => `${c.metric.env}/${c.metric.collector}`).join(', ') : 'all reporting',
      state: nColl == null || down.length ? 'warn' : 'ok' },
    ...(lat.get('prod|p50') != null
      ? [{ name: 'Latency', value: `${n1(lat.get('prod|p50')!)} ms`,
           sub: `p50 · p95 ${c0(lat.get('prod|p95'))} · p99 ${c0(lat.get('prod|p99'))}` }]
      : []),
  ];

  return {
    key: 'notivelo',
    title: 'Notivelo',
    subtitle: uptimeB.up === false ? 'Production is not answering'
      : uptimeB.up ? `Production is up on ${ver('prod') ?? 'an unknown build'}`
        : 'Production state unknown',
    stats, charts, rows,
    notivelo: { users: usersB, uptime: uptimeB, capacity: capacityB, storage: storageB, faults,
      open: faults.some((x) => x.detail) },
    note: notiveloNote(usersB.basis),
  };
}

// ------------------------------------------------------------------ build ---

const APPS: Record<string, { card: () => Promise<AppCard>; detail: () => Promise<AppDetail> }> = {
  notivelo: { card: notiveloCard, detail: notiveloDetail },
};

export async function appsOverview(): Promise<{ apps: AppCard[]; generated: number }> {
  const entries = Object.entries(APPS);
  const results = await Promise.allSettled(entries.map(([, v]) => v.card()));
  const apps: AppCard[] = results.map((r, i) => {
    const key = entries[i]?.[0] ?? 'unknown';
    return r.status === 'fulfilled'
      ? r.value
      : { key, name: key, icon: 'error', value: dash,
          sub: (r.reason as Error).message, state: 'bad' };
  });
  return { apps, generated: Date.now() };
}

export async function appDetail(key: string): Promise<AppDetail | null> {
  const a = APPS[key];
  if (!a) return null;
  return a.detail();
}
