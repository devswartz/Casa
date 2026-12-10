/*
 * Apple build status: events in, a card out, a push when it matters, and a
 * "Ship to TestFlight" button. Design: homelab docs/apple-build-workflow.md §5
 * items 1-4 and 7; contract and setup: docs/builds.md.
 *
 * WHAT COMES IN (one URL, three senders; src/builds-routes.ts)
 *   · apple-ci's notify.sh: `Authorization: Bearer <CASA_BUILDS_TOKEN>`, a JSON
 *     event {app, lane, stage, status, version, build, sha, duration_s, url,
 *     error}, validated strictly (unknown keys refused).
 *   · Xcode Cloud webhooks. Apple's docs give these NO secret and NO signature
 *     header (checked 2026-12-10), so the URL carries a per-app key:
 *     `?app=<app>&key=<hex HMAC-SHA256(secret, "xcode-cloud:<app>")>`. A
 *     leaked webhook URL speaks for that one app only and never reveals the
 *     bearer.
 *   · App Store Connect API webhooks, which ARE signed: `x-apple-signature:
 *     hmacsha256=<hex HMAC-SHA256 of the raw body, keyed with the secret>`.
 *     Any request carrying that header is verified against the raw bytes; a
 *     bad signature is a 401 whatever else the request has.
 *
 * DURABILITY. Last 50 events per app in <data>/builds.json, written to a temp
 * file, fsynced, renamed, directory fsynced. The 2xx is sent only after that.
 * A file that does not parse is NOT replaced: every write refuses with the
 * reason and the card shows it (never act on bad data).
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_EVENTS_PER_APP = 50;
export const DEFAULT_NIGHTLY_HOURS = 26;
/** A queued/running build with no word for this long stops counting as running (it is shown as lost). */
export const RUNNING_MAX_MS = 6 * 3_600_000;
/** A retried delivery (same content) within this window is the same event, not a new one. */
export const DUPLICATE_WINDOW_MS = 15 * 60_000;
export const STATUSES = ['queued', 'running', 'success', 'failure'] as const;
export type NotifyStatus = typeof STATUSES[number];
/** `canceled` comes only from Xcode Cloud (CANCELED/SKIPPED): it closes a run and never pushes. */
export type Status = NotifyStatus | 'canceled';
export type Source = 'notify' | 'xcode-cloud' | 'asc' | 'casa';

export interface BuildEvent {
  id: string;
  /** When casa received it (ms). */
  at: number;
  source: Source;
  app: string;
  lane: string;
  stage: string;
  status: Status;
  version: string | null;
  build: string | null;
  sha: string | null;
  duration_s: number | null;
  url: string | null;
  error: string | null;
}

export interface BuildApp {
  key: string;
  name: string;
  /** owner/repo on GitHub, for the Ship button. */
  repo: string | null;
  workflow: string;
  nightly: boolean;
  /** Hours between events before the app is STALE; null = never stale. */
  expectedHours: number | null;
  /** App Store Connect app id / Xcode Cloud product id, to place signed webhooks without ?app=. */
  ascAppId: string | null;
  xcProductId: string | null;
}

/* ------------------------------------------------------------- config --- */

const APP_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;

/**
 * The `builds:` section of lab.yaml (config/lab.example.yaml). Problems are
 * reported, and the offending app is left out, never half-read.
 */
export function parseBuildsConfig(doc: unknown): { apps: BuildApp[]; problems: string[] } {
  const problems: string[] = [];
  const apps: BuildApp[] = [];
  const sec = doc && typeof doc === 'object' ? (doc as Record<string, unknown>)['builds'] : undefined;
  if (sec === undefined || sec === null) return { apps, problems };
  const list = (sec as Record<string, unknown>)['apps'];
  if (!Array.isArray(list)) return { apps, problems: ['builds.apps must be a list'] };
  for (const [i, raw] of list.entries()) {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const where = `builds.apps[${i}]`;
    const key = String(o.key ?? '');
    if (!APP_KEY.test(key)) { problems.push(`${where}: key must match ${APP_KEY}`); continue; }
    if (apps.some((a) => a.key === key)) { problems.push(`${where}: duplicate key ${key}`); continue; }
    const repo = o.repo == null || o.repo === '' ? null : String(o.repo);
    if (repo !== null && !REPO.test(repo)) { problems.push(`${where} (${key}): repo must be owner/name`); continue; }
    const workflow = o.workflow == null || o.workflow === '' ? 'apple.yml' : String(o.workflow);
    if (!WORKFLOW.test(workflow)) { problems.push(`${where} (${key}): workflow must be a file name like apple.yml`); continue; }
    const nightly = o.nightly === true;
    let expectedHours: number | null = nightly ? DEFAULT_NIGHTLY_HOURS : null;
    if (o.expected_hours !== undefined && o.expected_hours !== null) {
      const h = Number(o.expected_hours);
      if (!Number.isFinite(h) || h <= 0 || h > 24 * 60) { problems.push(`${where} (${key}): expected_hours must be a number of hours (0-1440]`); continue; }
      expectedHours = h;
    }
    const idOf = (v: unknown) => (v == null || v === '' ? null : String(v));
    apps.push({
      key, name: o.name ? String(o.name).slice(0, 60) : key, repo, workflow, nightly, expectedHours,
      ascAppId: idOf(o.asc_app_id), xcProductId: idOf(o.xcode_cloud_product),
    });
  }
  return { apps, problems };
}

/* --------------------------------------------------------- validation --- */

const LANE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const BUILD = /^[0-9]{1,12}(\.[0-9]{1,12}){0,3}$/;
const SHA = /^[0-9a-f]{7,64}$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
export const ERROR_MAX = 500;
const KEYS = new Set(['app', 'lane', 'stage', 'status', 'version', 'build', 'sha', 'duration_s', 'url', 'error']);

/**
 * A notify.sh event, strictly: required app/lane/stage/status, every other
 * key optional but typed and bounded, and no key outside the contract.
 * Returns the reason on failure.
 */
export function parseNotifyEvent(raw: unknown, known: (app: string) => boolean): Omit<BuildEvent, 'id' | 'at' | 'source'> | Error {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return new Error('body must be a JSON object');
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.has(k)) return new Error(`unknown field ${JSON.stringify(k).slice(0, 40)}`);
  const req = (k: string, re: RegExp, what: string): string | Error => {
    const v = o[k];
    if (typeof v !== 'string' || v === '') return new Error(`${k} is required (${what})`);
    if (!re.test(v)) return new Error(`${k} must be ${what}`);
    return v;
  };
  const opt = (k: string, re: RegExp, what: string): string | null | Error => {
    let v = o[k];
    if (v === undefined || v === null || v === '') return null;
    if (k === 'build' && typeof v === 'number' && Number.isInteger(v) && v >= 0) v = String(v);
    if (typeof v !== 'string' || !re.test(v)) return new Error(`${k} must be ${what}`);
    return v;
  };
  const app = req('app', APP_KEY, 'a lowercase app key like casahub');
  if (app instanceof Error) return app;
  if (!known(app)) return new Error(`app ${app} is not configured on casa (lab.yaml builds.apps)`);
  const lane = req('lane', LANE, 'a lowercase word like nightly, tag, manual, testflight');
  if (lane instanceof Error) return lane;
  const stage = req('stage', LANE, 'a lowercase word like checks, archive, validate, upload, testflight');
  if (stage instanceof Error) return stage;
  const status = o.status;
  if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) return new Error(`status must be one of ${STATUSES.join('|')}`);
  const version = opt('version', VERSION, 'a version like 1.0.3');
  if (version instanceof Error) return version;
  const build = opt('build', BUILD, 'a build number like 104 or 412.7');
  if (build instanceof Error) return build;
  const sha = opt('sha', SHA, 'a lowercase hex commit sha (7-64)');
  if (sha instanceof Error) return sha;
  let duration: number | null = null;
  if (o.duration_s !== undefined && o.duration_s !== null) {
    const d = o.duration_s;
    if (typeof d !== 'number' || !Number.isFinite(d) || d < 0 || d > 7 * 86_400) return new Error('duration_s must be a number of seconds (0-604800)');
    duration = Math.round(d);
  }
  let url: string | null = null;
  if (o.url !== undefined && o.url !== null && o.url !== '') {
    if (typeof o.url !== 'string' || o.url.length > 500 || CONTROL.test(o.url) || !/^https:\/\/[^\s/]+\/\S*$/.test(o.url)) return new Error('url must be an https:// URL of at most 500 characters');
    url = o.url;
  }
  let error: string | null = null;
  if (o.error !== undefined && o.error !== null && o.error !== '') {
    if (typeof o.error !== 'string') return new Error('error must be a string');
    if (o.error.length > ERROR_MAX) return new Error(`error is longer than ${ERROR_MAX} characters (send the first lines)`);
    error = o.error.replace(CONTROL, ' ');
  }
  return { app, lane, stage, status: status as NotifyStatus, version, build, sha, duration_s: duration, url, error };
}

/* ---------------------------------------------------------- signatures --- */

const hmacHex = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex');

function sameHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b) || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * App Store Connect's `x-apple-signature: hmacsha256=<hex>` over the RAW body.
 * Apple's test vector (secret "This is my secret", body "Hello, World!") is in
 * test/builds.test.mjs.
 */
export function verifyAppleSignature(header: unknown, rawBody: Buffer, secret: string): boolean {
  if (!secret || typeof header !== 'string') return false;
  const m = /^hmacsha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!m) return false;
  return sameHex(m[1]!.toLowerCase(), hmacHex(secret, rawBody));
}

/** The per-app key an unsigned Xcode Cloud webhook URL carries. */
export function xcodeCloudKey(secret: string, app: string): string {
  return hmacHex(secret, `xcode-cloud:${app}`);
}

export function xcodeCloudKeyMatches(given: unknown, secret: string, app: string): boolean {
  if (!secret || typeof given !== 'string') return false;
  return sameHex(given.toLowerCase(), xcodeCloudKey(secret, app));
}

export function bearerMatches(presented: string, configured: string): boolean {
  if (!presented || !configured) return false;
  return sameHex(hmacHex('casa-builds', presented), hmacHex('casa-builds', configured));
}

/* ------------------------------------------------------ apple payloads --- */

const get = (o: unknown, ...path: string[]): unknown => {
  let cur = o;
  for (const p of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
};

export function isXcodeCloudPayload(body: unknown): boolean {
  return typeof get(body, 'ciBuildRun', 'id') === 'string' && typeof get(body, 'metadata', 'attributes', 'eventType') === 'string';
}

/** Which configured app an Apple payload is about: ?app= first, else its ids. */
export function appForApplePayload(body: unknown, apps: BuildApp[], appParam: string | null): BuildApp | null {
  if (appParam) return apps.find((a) => a.key === appParam) ?? null;
  const ascId = get(body, 'app', 'id');
  const productId = get(body, 'ciProduct', 'id');
  return apps.find((a) => (a.ascAppId && a.ascAppId === ascId) || (a.xcProductId && a.xcProductId === productId)) ?? null;
}

/**
 * An Xcode Cloud webhook as an event. BUILD_CREATED -> queued, BUILD_STARTED
 * -> running, BUILD_COMPLETED -> success / failure (FAILED, ERRORED) /
 * canceled (CANCELED, SKIPPED). Any other event type -> null (acknowledged,
 * not stored). `build` is ciBuildRun.number, which §3.5 makes the app's build
 * number, so a failure seen here and from notify.sh dedupes to one push.
 */
export function mapXcodeCloud(body: unknown, app: string): Omit<BuildEvent, 'id' | 'at' | 'source'> | null {
  const type = String(get(body, 'metadata', 'attributes', 'eventType') ?? '');
  const a = (get(body, 'ciBuildRun', 'attributes') ?? {}) as Record<string, unknown>;
  let status: Status;
  if (type === 'BUILD_CREATED') status = 'queued';
  else if (type === 'BUILD_STARTED') status = 'running';
  else if (type === 'BUILD_COMPLETED') {
    const c = String(a.completionStatus ?? '');
    status = c === 'SUCCEEDED' ? 'success' : c === 'FAILED' || c === 'ERRORED' ? 'failure' : c === 'CANCELED' || c === 'SKIPPED' ? 'canceled' : 'failure';
  } else return null;
  const num = a.number;
  const build = typeof num === 'number' && Number.isInteger(num) && num >= 0 ? String(num) : typeof num === 'string' && BUILD.test(num) ? num : null;
  const shaRaw = String(get(a, 'sourceCommit', 'commitSha') ?? '').toLowerCase();
  const sha = SHA.test(shaRaw) ? shaRaw : null;
  const t0 = Date.parse(String(a.startedDate ?? '')), t1 = Date.parse(String(a.finishedDate ?? ''));
  const duration = Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? Math.round((t1 - t0) / 1000) : null;
  let error: string | null = null;
  if (status === 'failure') {
    const actions = Array.isArray(get(body, 'ciBuildActions')) ? get(body, 'ciBuildActions') as unknown[] : [];
    const bad = actions.map((x) => (get(x, 'attributes') ?? {}) as Record<string, unknown>)
      .filter((x) => x.completionStatus && x.completionStatus !== 'SUCCEEDED')
      .map((x) => {
        const errs = Number(get(x, 'issueCounts', 'errors') ?? 0);
        const tf = Number(get(x, 'issueCounts', 'testFailures') ?? 0);
        const n = [errs ? `${errs} error${errs === 1 ? '' : 's'}` : '', tf ? `${tf} test failure${tf === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
        return `${String(x.name ?? x.actionType ?? 'action')} ${String(x.completionStatus).toLowerCase()}${n ? ` (${n})` : ''}`;
      });
    error = (bad.length ? bad.join('; ') : `Xcode Cloud: ${String(a.completionStatus ?? 'unknown completion status').toLowerCase()}`).replace(CONTROL, ' ').slice(0, ERROR_MAX);
  }
  const workflow = String(get(body, 'ciWorkflow', 'attributes', 'name') ?? '');
  return {
    app, lane: 'xcode-cloud', stage: workflow ? slug(workflow) : 'xcode-cloud', status,
    version: null, build, sha, duration_s: duration, url: null, error,
  };
}

const slug = (s: string) => (s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'xcode-cloud').replace(/^([^a-z])/, 'x$1');

/**
 * An App Store Connect API webhook. Only BUILD_UPLOAD_STATE_UPDATED is about
 * builds: COMPLETE -> success at stage `upload` (processing in ASC, NOT
 * "on TestFlight", so it never pushes success); FAILED -> failure. A ping or
 * any other type -> null (acknowledged, not stored).
 */
export function mapAscWebhook(body: unknown, app: string): Omit<BuildEvent, 'id' | 'at' | 'source'> | null {
  if (get(body, 'data', 'type') !== 'buildUploadStateUpdated') return null;
  const state = String(get(body, 'data', 'attributes', 'newState') ?? '');
  const status: Status | null = state === 'COMPLETE' ? 'success' : state === 'FAILED' ? 'failure' : /^(PROCESSING|AWAITING_UPLOAD|UPLOADING)$/.test(state) ? 'running' : null;
  if (!status) return null;
  return {
    app, lane: 'asc', stage: 'upload', status, version: null, build: null, sha: null, duration_s: null, url: null,
    error: status === 'failure' ? `App Store Connect: build upload ${state.toLowerCase()} (upload ${String(get(body, 'data', 'relationships', 'instance', 'data', 'id') ?? '?').slice(0, 40)})` : null,
  };
}

/* --------------------------------------------------------------- store --- */

interface StoreFile { v: 1; events: Record<string, BuildEvent[]>; pushed: Array<{ k: string; at: number }> }

export class BuildStore {
  readonly path: string;
  private data: StoreFile = { v: 1, events: {}, pushed: [] };
  /** Why the file could not be read; while set, every write refuses. */
  loadError: string | null = null;

  constructor(dataDir: string, private fsyncDir = true) {
    this.path = join(dataDir, 'builds.json');
    if (!existsSync(this.path)) return;
    try {
      const d = JSON.parse(readFileSync(this.path, 'utf8')) as StoreFile;
      if (!d || d.v !== 1 || typeof d.events !== 'object' || !Array.isArray(d.pushed)) throw new Error('not a version-1 build store');
      this.data = d;
    } catch (e) {
      this.loadError = `${this.path} is unreadable (${(e as Error).message}); fix or move it aside, casa will not overwrite it`;
    }
  }

  events(app: string): BuildEvent[] { return this.data.events[app] ?? []; }
  wasPushed(k: string): boolean { return this.data.pushed.some((p) => p.k === k); }

  /** The same delivery again (Apple and notify.sh both retry): the stored twin, or null. */
  findDuplicate(ev: Omit<BuildEvent, 'id' | 'at'>, now: number): BuildEvent | null {
    const same = (a: BuildEvent) => a.source === ev.source && a.lane === ev.lane && a.stage === ev.stage && a.status === ev.status
      && a.build === ev.build && a.sha === ev.sha && a.version === ev.version && a.error === ev.error && a.url === ev.url;
    return this.events(ev.app).slice(-10).find((a) => now - a.at < DUPLICATE_WINDOW_MS && same(a)) ?? null;
  }

  /** Append (keeping the last 50 for the app) and write durably. Throws with the reason. */
  append(ev: BuildEvent): void {
    const next: StoreFile = { ...this.data, events: { ...this.data.events, [ev.app]: [...this.events(ev.app), ev].slice(-MAX_EVENTS_PER_APP) } };
    this.write(next);
  }

  markPushed(k: string, at: number): void {
    const pushed = [...this.data.pushed, { k, at }].filter((p) => at - p.at < 30 * 86_400_000).slice(-500);
    this.write({ ...this.data, pushed });
  }

  private write(next: StoreFile): void {
    if (this.loadError) throw new Error(this.loadError);
    const tmp = `${this.path}.tmp-${process.pid}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(next));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    if (this.fsyncDir) {
      const dfd = openSync(join(this.path, '..'), 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    }
    this.data = next;
  }
}

/* -------------------------------------------------------------- status --- */

/** Reached TestFlight: success at stage `testflight`, or a `testflight`-lane run's final `upload`/`done` stage. */
export function reachedTestFlight(e: Pick<BuildEvent, 'status' | 'lane' | 'stage'>): boolean {
  return e.status === 'success' && (e.stage === 'testflight' || (e.lane === 'testflight' && (e.stage === 'upload' || e.stage === 'done')));
}

const isOpen = (s: Status) => s === 'queued' || s === 'running';

export interface AppStatus {
  key: string;
  name: string;
  repo: string | null;
  nightly: boolean;
  expected_hours: number | null;
  last_event_at: number | null;
  last_testflight: { version: string | null; build: string | null; at: number; lane: string; duration_s: number | null; url: string | null } | null;
  /** A build queued or running now (newest event open and younger than 6 h). */
  running: { status: Status; lane: string; stage: string; build: string | null; since: number; url: string | null } | null;
  /** The newest event is open but older than 6 h: the run went silent. A fault, shown. */
  lost: { status: Status; lane: string; stage: string; since: number } | null;
  /** The newest finished event, when it is a failure. */
  last_failure: { stage: string; lane: string; build: string | null; error: string | null; at: number; url: string | null } | null;
  stale: boolean;
  stale_reason: string | null;
}

const hrs = (ms: number) => { const h = ms / 3_600_000; return h < 10 ? `${Math.round(h * 10) / 10} h` : `${Math.round(h)} h`; };

export function appStatus(app: BuildApp, events: BuildEvent[], now: number): AppStatus {
  const newest = events.length ? events[events.length - 1]! : null;
  const tf = [...events].reverse().find(reachedTestFlight) ?? null;
  const finished = [...events].reverse().find((e) => !isOpen(e.status)) ?? null;
  const open = newest && isOpen(newest.status) ? newest : null;
  const running = open && now - open.at < RUNNING_MAX_MS ? open : null;
  const lost = open && !running ? open : null;
  let stale = false;
  let staleReason: string | null = null;
  if (app.expectedHours !== null) {
    const why = app.nightly ? `nightly expected every ${app.expectedHours} h` : `expected every ${app.expectedHours} h`;
    if (!newest) { stale = true; staleReason = `no build event received yet (${why})`; }
    else if (now - newest.at > app.expectedHours * 3_600_000) { stale = true; staleReason = `no build event for ${hrs(now - newest.at)} (${why})`; }
  }
  return {
    key: app.key, name: app.name, repo: app.repo, nightly: app.nightly, expected_hours: app.expectedHours,
    last_event_at: newest?.at ?? null,
    last_testflight: tf ? { version: tf.version, build: tf.build, at: tf.at, lane: tf.lane, duration_s: tf.duration_s, url: tf.url } : null,
    running: running ? { status: running.status, lane: running.lane, stage: running.stage, build: running.build, since: running.at, url: running.url } : null,
    lost: lost ? { status: lost.status, lane: lost.lane, stage: lost.stage, since: lost.at } : null,
    last_failure: finished && finished.status === 'failure'
      ? { stage: finished.stage, lane: finished.lane, build: finished.build, error: finished.error, at: finished.at, url: finished.url } : null,
    stale, stale_reason: staleReason,
  };
}

/* ---------------------------------------------------------------- push --- */

export type PushKind = 'failure' | 'testflight';

export function pushKind(e: BuildEvent): PushKind | null {
  if (e.status === 'failure') return 'failure';
  if (reachedTestFlight(e)) return 'testflight';
  return null;
}

/**
 * One push per build per kind: keyed by app + build number (the build number
 * is shared by notify.sh and Xcode Cloud, §3.5). No build number: the commit,
 * else the event itself (it then always pushes).
 */
export function dedupeKey(e: BuildEvent, kind: PushKind): string {
  const id = e.build ? `b${e.build}` : e.sha ? `s${e.sha}` : `e${e.id}`;
  return `${kind}:${e.app}:${id}`;
}

const mins = (s: number | null) => (s == null ? null : s < 5400 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.round(s / 360) / 10} h`);
const firstLine = (s: string | null) => (s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';

export function pushPayload(e: BuildEvent, kind: PushKind, name: string): Record<string, unknown> {
  const vb = [e.version, e.build ? `(${e.build})` : ''].filter(Boolean).join(' ');
  const title = kind === 'testflight'
    ? `${name}${vb ? ` ${vb}` : ''} on TestFlight${mins(e.duration_s) ? `, ${mins(e.duration_s)}` : ''}`
    : `${name}${vb ? ` ${vb}` : ''} build failed`;
  const body = kind === 'testflight'
    ? `${e.lane} build${e.sha ? ` of ${e.sha.slice(0, 7)}` : ''}`
    : `${e.stage} (${e.lane}): ${firstLine(e.error) || 'no error line was sent'}`;
  return {
    aps: { alert: { title: title.slice(0, 120), body: body.slice(0, 240) }, sound: 'default', 'thread-id': `build-${e.app}` },
    casa_url: 'casa://lab/builds',
  };
}

/* ------------------------------------------------------------ dispatch --- */

export const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._\/-]{1,100}$/;

export interface Fetcher { (url: string, init: RequestInit): Promise<Response> }

/** Why the Ship button cannot work for this app, or null. Never says anything about the token but whether it is set. */
export function dispatchUnavailable(app: BuildApp, token: string): string | null {
  if (!app.repo) return `no GitHub repo is configured for ${app.key} (lab.yaml builds.apps[].repo)`;
  if (!token) return 'GitHub token not set (see docs/builds.md: secrets/github-dispatch-token)';
  return null;
}

/** `workflow_dispatch` on the app's workflow with testflight=true. Throws with GitHub's reason. */
export async function dispatchWorkflow(f: Fetcher, token: string, app: BuildApp, ref: string): Promise<{ url: string }> {
  const api = `https://api.github.com/repos/${app.repo}/actions/workflows/${encodeURIComponent(app.workflow)}/dispatches`;
  const r = await f(api, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'casa' },
    body: JSON.stringify({ ref, inputs: { testflight: 'true' } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 204 || r.status === 200) return { url: `https://github.com/${app.repo}/actions/workflows/${app.workflow}` };
  let msg = '';
  try { msg = String(((await r.json()) as { message?: unknown }).message ?? ''); } catch { /* not JSON */ }
  throw new Error(`GitHub answered ${r.status}${msg ? `: ${msg.slice(0, 200)}` : ''}`);
}

/** Tags for the ref picker (newest first as GitHub lists them), max 20. */
export async function listTags(f: Fetcher, token: string, app: BuildApp): Promise<string[]> {
  const r = await f(`https://api.github.com/repos/${app.repo}/tags?per_page=20`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'casa' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`GitHub answered ${r.status} listing tags`);
  const d = (await r.json()) as Array<{ name?: unknown }>;
  return (Array.isArray(d) ? d : []).map((t) => String(t.name ?? '')).filter((n) => REF.test(n)).slice(0, 20);
}

export const newEventId = () => randomUUID();
