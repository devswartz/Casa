import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import type { Policy } from './policy.js';
import { validatePolicy } from './policy.js';

export interface UserMapping {
  user: string;
  role: string;
  sub?: string | null;
  email?: string | null;
}

/**
 * A numeric env var, or the default.
 *
 * The non-finite branch matters more than it looks. `CASA_LOCATION_MIN_METRES='25m'`
 * used to yield NaN, and NaN makes every comparison false — so the location
 * throttle silently stopped storing anything but place changes, with no error
 * anywhere. A typo must not be able to disable a feature quietly.
 */
const num = (v: string | undefined, fallback: number) => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    console.warn(`casa: env value ${JSON.stringify(v)} is not a number, using ${fallback}`);
    return fallback;
  }
  return n;
};

/**
 * The APNs signing key, as PEM.
 *
 * Apple hands you a `.p8` file, and a PKCS#8 PEM is inherently multi-line —
 * which a docker `.env` file cannot carry. The old route was to linearize it
 * into `CASA_APNS_KEY` with literal `\n`, by hand, for a value you only get to
 * download once. `CASA_APNS_KEY_FILE` points at the file instead, so the key
 * is dropped on the box as Apple gave it and nothing retypes it.
 */
const apnsKey = (): string => {
  const file = process.env.CASA_APNS_KEY_FILE ?? '';
  if (file !== '') {
    try {
      return readFileSync(file, 'utf8');
    } catch (e) {
      // Not fatal: push is optional, and a missing key must not take the house
      // app down. push.configured() goes false and sends throw instead.
      console.error(`casa: APNs key file ${file} is unreadable: ${(e as Error).message}`);
      return '';
    }
  }
  return process.env.CASA_APNS_KEY ?? '';
};

/**
 * Every setting that resolves to a file in the house's config directory.
 *
 * A table rather than one bare `process.env.X ?? <real path>` fallback per
 * setting, for one reason: the fixture-mode guard below has to be able to
 * ENUMERATE them. `peoplePath` arrived as a lone fallback of that shape and the
 * `demo:` service in docker-compose.yml was never taught to override it, so
 * the reviewer instance — which bind-mounts the same real ./config as the live
 * app — read the real roster and would have served three real names and their
 * device_tracker ids to anyone who got through the demo password. Nothing
 * could have caught it, because nothing knew the path existed.
 *
 * Declare a config file here and three things come free: the guard below
 * refuses to start a demo that resolves it to a real file, a self-test asserts
 * the `demo:` service overrides it, and another self-test fails if a future
 * config path is declared anywhere in src/ but here.
 *
 * CASA_FIXTURE_FILE is deliberately NOT in this table — it is the mode switch,
 * not household config, and the invented house it names (fixture-states.json)
 * is committed under its own name rather than as an `*.example.*`. It gets its
 * own, narrower check in fixtureConfigProblems().
 */
export const CONFIG_PATHS = {
  policyPath: { envVar: 'CASA_POLICY', real: '/app/config/policy.yaml' },
  usersPath: { envVar: 'CASA_USERS', real: '/app/config/users.yaml' },
  homePath: { envVar: 'CASA_HOME', real: '/app/config/home.yaml' },
  labPath: { envVar: 'CASA_LAB', real: '/app/config/lab.yaml' },
  housePath: { envVar: 'CASA_HOUSE', real: '/app/config/critical.yaml' },
  peoplePath: { envVar: 'CASA_PEOPLE_PATH', real: '/app/config/people.yaml' },
} as const;

export type ConfigPathKey = keyof typeof CONFIG_PATHS;

/** An env lookup, injectable so the self-tests can provoke the guard. */
export type EnvLookup = (name: string) => string | undefined;

const fromEnv: EnvLookup = (name) => process.env[name];

/** Resolve one declared config path: the env override, or the real default. */
export const configPath = (key: ConfigPathKey, lookup: EnvLookup = fromEnv): string =>
  lookup(CONFIG_PATHS[key].envVar) ?? CONFIG_PATHS[key].real;

/** The only file names a demo instance may read out of the config directory. */
const EXAMPLE_FILE = /\.example\.(ya?ml|json)$/;

const baseName = (p: string) => p.split('/').pop() ?? p;

/**
 * Why a fixture-mode instance must not start, if it must not.
 *
 * Pure and injectable: the self-test provokes every branch of this without a
 * server, and the real `demo:` environment out of docker-compose.yml is fed
 * through it as written.
 *
 * Returns [] when CASA_FIXTURE_FILE is unset — a real instance is SUPPOSED to
 * read the real files, and this says nothing about it.
 */
export function fixtureConfigProblems(lookup: EnvLookup = fromEnv): string[] {
  const fixture = lookup('CASA_FIXTURE_FILE') ?? '';
  if (fixture === '') return [];

  const problems: string[] = [];

  // The invented house itself. A real states dump would be real household
  // data, so the one thing this must not be is one of the real configs.
  const realNames = new Set(Object.values(CONFIG_PATHS).map((c) => baseName(c.real)));
  if (realNames.has(baseName(fixture))) {
    problems.push(`CASA_FIXTURE_FILE=${fixture} is a real household config, not an invented house`);
  } else if (!fixture.endsWith('.json')) {
    problems.push(`CASA_FIXTURE_FILE=${fixture} is not a .json states file`);
  }

  for (const key of Object.keys(CONFIG_PATHS) as ConfigPathKey[]) {
    const { envVar } = CONFIG_PATHS[key];
    const override = lookup(envVar);
    const path = configPath(key, lookup);
    if (EXAMPLE_FILE.test(path)) continue;
    problems.push(
      `${envVar}=${path} is not a committed *.example.* file` +
        (override === undefined
          ? ' (unset, so it fell through to the real household default)'
          : ''),
    );
  }

  return problems;
}

/**
 * Fail closed. A demo that refuses to boot is strictly better than one that
 * boots holding the real roster.
 *
 * Called at module load rather than from server.ts on purpose: every entry
 * point that can read a config — the server, `npm run mint`, anything under
 * tools/ — imports this module, so there is no path that can forget to ask.
 */
export function assertFixtureConfig(lookup: EnvLookup = fromEnv): void {
  const problems = fixtureConfigProblems(lookup);
  if (problems.length === 0) return;
  throw new Error(
    'casa: CASA_FIXTURE_FILE is set, so this is a demo instance, but these config ' +
      `paths do not point at committed examples:\n  - ${problems.join('\n  - ')}\n` +
      'Refusing to start. Point each at its *.example.* counterpart in docker-compose.yml.',
  );
}

assertFixtureConfig();

/**
 * The sample media library (src/media-demo.ts) is for the reviewer demo and
 * nothing else. Its switch, CASA_MEDIA_DEMO=1, lives only in `.env.demo`, and
 * it is honoured only in fixture mode: a real instance that somehow got the
 * variable must refuse to boot rather than show a household invented books and
 * films in place of its own library. Exactly "1"; anything else set is a typo
 * that should be loud, not quietly off.
 */
export function mediaDemoProblems(lookup: EnvLookup = fromEnv): string[] {
  const v = lookup('CASA_MEDIA_DEMO');
  if (v === undefined || v.trim() === '') return [];
  const problems: string[] = [];
  if (v.trim() !== '1') problems.push(`CASA_MEDIA_DEMO=${v} is not 1 (unset it to turn the sample library off)`);
  if ((lookup('CASA_FIXTURE_FILE') ?? '') === '') {
    problems.push('CASA_MEDIA_DEMO is set but CASA_FIXTURE_FILE is not: the sample media library is for the fixture-mode reviewer demo only');
  }
  return problems;
}

/** Both switches, or the real Audiobookshelf/Jellyfin/Jellyseerr clients. */
export function mediaDemoEnabled(lookup: EnvLookup = fromEnv): boolean {
  return mediaDemoProblems(lookup).length === 0
    && (lookup('CASA_MEDIA_DEMO') ?? '').trim() === '1'
    && (lookup('CASA_FIXTURE_FILE') ?? '') !== '';
}

export function assertMediaDemoConfig(lookup: EnvLookup = fromEnv): void {
  const problems = mediaDemoProblems(lookup);
  if (problems.length === 0) return;
  throw new Error(`casa: refusing to start:\n  - ${problems.join('\n  - ')}`);
}

assertMediaDemoConfig();

export const env = {
  port: num(process.env.CASA_PORT, 8080),
  host: process.env.CASA_HOST ?? '0.0.0.0',
  dataDir: process.env.CASA_DATA ?? '/data',
  policyPath: configPath('policyPath'),
  usersPath: configPath('usersPath'),
  homePath: configPath('homePath'),
  labPath: configPath('labPath'),
  housePath: configPath('housePath'),
  /** Fixture mode: serve an invented house from this file, never a real one. */
  fixtureFile: process.env.CASA_FIXTURE_FILE ?? '',
  /** Password for the reviewer demo. Only honoured in fixture mode. */
  demoPassword: process.env.CASA_DEMO_PASSWORD ?? '',
  /** The reviewer demo's sample books, films and shows. See mediaDemoEnabled(). */
  mediaDemo: mediaDemoEnabled(),
  haUrl: (process.env.CASA_HA_URL ?? '').replace(/\/+$/, ''),
  haToken: process.env.CASA_HA_TOKEN ?? '',
  oidcIssuer: process.env.CASA_OIDC_ISSUER ?? '',
  oidcJwks: process.env.CASA_OIDC_JWKS ?? '',
  oidcAudience: process.env.CASA_OIDC_AUDIENCE ?? 'casa',
  /** When set, HS256 tokens minted by `npm run mint` are accepted. Phase-zero
   *  only: this MUST be unset before the hostname is published. */
  devSecret: process.env.CASA_DEV_SECRET ?? '',
  accessTtlSec: num(process.env.CASA_ACCESS_TTL, 600),
  stepUpMaxAgeSec: num(process.env.CASA_STEPUP_MAX_AGE, 120),
  /** After a successful step-up on a SURFACE (finance), how long before it is
   *  demanded again. Entity step-up (locks, garage) is never granted: those
   *  stay per-action. */
  surfaceGrantSec: num(process.env.CASA_SURFACE_GRANT_SEC, 900),
  /** Lifetime of a signed asset URL handed to an <img> tag. */
  assetUrlTtlSec: num(process.env.CASA_ASSET_URL_TTL, 1800),

  /** Secret for signed, expiring asset URLs (push images fetched with no session). */
  signingSecret: process.env.CASA_SIGNING_SECRET ?? '',
  publicBase: (process.env.CASA_PUBLIC_BASE ?? '').replace(/\/+$/, ''),

  /** Music: Spotify Connect (docs/spotify.md). No client id = Music says it is not set up. */
  spotifyClientId: (process.env.SPOTIFY_CLIENT_ID ?? '').trim(),
  spotifyClientSecret: (process.env.SPOTIFY_CLIENT_SECRET ?? '').trim(),
  spotifyRedirectUri: (process.env.SPOTIFY_REDIRECT_URI ?? 'https://home.devswartz.com/api/v1/spotify/callback').trim(),

  // Upstreams. An empty value disables that surface rather than erroring.
  frigateUrl: (process.env.CASA_FRIGATE_URL ?? '').replace(/\/+$/, ''),
  jellyfinUrl: (process.env.CASA_JELLYFIN_URL ?? '').replace(/\/+$/, ''),
  jellyfinToken: process.env.CASA_JELLYFIN_TOKEN ?? '',
  jellyfinUserId: process.env.CASA_JELLYFIN_USER_ID ?? '',
  /** Public Jellyfin origin, for "open this in Jellyfin" links that work off-LAN. */
  jellyfinPublicBase: (process.env.CASA_JELLYFIN_PUBLIC_BASE ?? '').replace(/\/+$/, ''),
  prometheusUrl: (process.env.CASA_PROMETHEUS_URL ?? '').replace(/\/+$/, ''),
  sureUrl: (process.env.CASA_SURE_URL ?? '').replace(/\/+$/, ''),
  sureKey: process.env.CASA_SURE_KEY ?? '',
  /*
   * The agent re-login service on CT105 (`claude-relogin.service`, LAN-only on
   * :8992). Both empty on the demo, which is what keeps that control off the
   * public instance — absence, not a flag. See src/agentlogin.ts.
   */
  reloginUrl: (process.env.CASA_RELOGIN_URL ?? '').replace(/\/+$/, ''),
  reloginToken: process.env.CASA_RELOGIN_TOKEN ?? '',

  /*
   * Claude Code from the phone: the runners allowed to dial in, as
   * `id:account:sha256-of-secret[,…]`. casa holds hashes only and no Claude
   * credential of any kind. Empty on the demo, which with the fixture-mode
   * refusal in src/claude.ts keeps the whole surface off the public instance.
   */
  claudeRunners: process.env.CASA_CLAUDE_RUNNERS ?? '',
  /** Machines casa can Wake-on-LAN: runner:mac:broadcast:ip:waker, comma separated (src/claude.ts parseWake). */
  claudeWake: process.env.CASA_CLAUDE_WAKE ?? '',
  /** casa sends the magic packet itself too (src/wol.ts), before the relay runners; '0' turns it off. */
  claudeWakeDirect: (process.env.CASA_CLAUDE_WAKE_DIRECT ?? '1').trim() !== '0',
  /*
   * Permission mode for NEW phone sessions: full access, the same as this
   * box's own Claude Code (Devon, 2026-12-01: "it should be assumed claude
   * has basic permissions like this"). A runner's own `defaultMode` overrides
   * it for that machine; the per-session picker still chooses Ask or Plan.
   */
  claudeDefaultMode: process.env.CASA_CLAUDE_DEFAULT_MODE ?? 'bypassPermissions',
  /** Days a FINISHED chat keeps its messages; 0 = forever (src/claude-retention.ts says what finished means). */
  claudeEventKeepDays: num(process.env.CASA_CLAUDE_EVENT_KEEP_DAYS, 30),
  /** Days a FINISHED chat keeps its attached files; 0 = forever (src/claude-file-retention.ts). */
  claudeFileKeepDays: num(process.env.CASA_CLAUDE_FILE_KEEP_DAYS, 30),

  // Assistant
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? '',
  chatModel: process.env.CASA_CHAT_MODEL ?? 'claude-opus-5-6',
  chatDailyTokenCap: num(process.env.CASA_CHAT_DAILY_TOKEN_CAP, 2_000_000),

  // Kitchen (docs/kitchen.md): the model that reads recipe pages and photos
  // (same ANTHROPIC_API_KEY), and the HA todo entity of Alexa's shopping
  // list, kept in step with Casa's list while set (always on; unset = no
  // Alexa). Not committed: the Alexa list's entity id carries an e-mail address.
  kitchenModel: process.env.CASA_KITCHEN_MODEL || 'claude-haiku-5-5',
  /** Receipts (docs/receipts.md): the Claude model that reads photos and PDFs. */
  receiptsModel: process.env.CASA_RECEIPTS_MODEL || process.env.CASA_KITCHEN_MODEL || 'claude-haiku-5-5',
  kitchenAlexaTodo: process.env.CASA_KITCHEN_ALEXA_TODO ?? '',
  /** More Alexa lists, each for one store: "Costco=todo.…, Walmart=todo.…". */
  kitchenAlexaLists: process.env.CASA_KITCHEN_ALEXA_LISTS ?? '',
  // Claude matching of shopping-list words to catalogue items: a daily token
  // cap (input + output) after which rows stay as typed and say why.
  kitchenNormalizeDailyTokenCap: num(process.env.CASA_KITCHEN_NORMALIZE_DAILY_TOKEN_CAP, 200_000),

  // APNs (cannot be exercised until the native shell exists)
  apnsKey: apnsKey(),
  apnsKeyId: process.env.CASA_APNS_KEY_ID ?? '',
  apnsTeamId: process.env.CASA_APNS_TEAM_ID ?? '',
  apnsTopic: process.env.CASA_APNS_TOPIC ?? '',
  apnsSandbox: (process.env.CASA_APNS_SANDBOX ?? 'false') === 'true',

  // Apple's associated-domains file is served from this app, for both
  // home.devswartz.com and (by a path-scoped tunnel rule) the IdP's hostname.
  // Kept in env rather than in the repo: the team id is not a secret, but this
  // repo is public and the house's own identifiers do not belong in it.
  appleTeamId: process.env.CASA_APPLE_TEAM_ID ?? '',
  appleBundleId: process.env.CASA_APPLE_BUNDLE_ID ?? '',

  webRoot: process.env.CASA_WEB_ROOT ?? '/app/web',

  /** Where CT106's nightly clip archive is mounted, read-only. */
  archiveDir: process.env.CASA_ARCHIVE_DIR ?? '/archive',
  /** The house's own clock. Frigate buckets recordings by LOCAL day and hour. */
  tz: process.env.CASA_TZ ?? 'America/Chicago',

  // People / location history. See docs/design/people.md.
  peoplePath: configPath('peoplePath'),
  /** 0 = keep forever. Two throttled phones are ~35k rows a year. */
  locationKeepDays: num(process.env.CASA_LOCATION_KEEP_DAYS, 0),
  /** A parked phone reports every few seconds; this is the throttle. */
  locationMinMetres: num(process.env.CASA_LOCATION_MIN_METRES, 25),
  /** …unless this long has passed, or the resolved place changed. */
  locationMinSec: num(process.env.CASA_LOCATION_MIN_SEC, 60),
  /** One-time import from HA's recorder on first start. It purges at 10 days,
   *  so there is nothing older to fetch and this only ever runs once. */
  locationBackfillDays: num(process.env.CASA_LOCATION_BACKFILL_DAYS, 10),
  /** Push casa's own fixes back into HA. Leave off: six automations key off
   *  HA's presence and one of them opens the garage door on arrival. */
  locationPushHa: (process.env.CASA_LOCATION_PUSH_HA ?? 'false') === 'true',
  /** Older than this and the UI says so instead of implying it is live. Also
   *  how long a tracker may sit unchanged before a tracker behind it in the
   *  person's list is allowed to speak. */
  locationStaleSec: num(process.env.CASA_LOCATION_STALE_SEC, 2700),
  /** Keep-up check-in cadence for a phone held at a place, minutes; 0 turns it off (src/phone-health.ts KEEP_UP_MS). */
  keepUpMin: num(process.env.CASA_KEEP_UP_MIN, 20),
  /** Hysteresis. A place is ENTERED at its radius but only LEFT this much
   *  past it, so a motionless phone jittering across a boundary does not
   *  manufacture a visit per fix. */
  locationExitMarginM: num(process.env.CASA_LOCATION_EXIT_MARGIN_M, 50),
  /** A fix this coarse says nothing about which side of a 100 m boundary the
   *  phone is on, so it is stored but not allowed to change the place. */
  locationPlaceAccuracyMax: num(process.env.CASA_LOCATION_PLACE_ACCURACY_MAX, 250),
  /** A place visit shorter than this, between two stays at the SAME place, is
   *  GPS noise rather than a trip, and is folded back into them. */
  locationMinDwellSec: num(process.env.CASA_LOCATION_MIN_DWELL_SEC, 180),
  /**
   * Arrival/departure pushes for saved places (src/place-alerts.ts).
   * `live` sends through APNs; `dry-run` derives and logs exactly what it
   * WOULD send and sends nothing; `off` does not derive at all. Every
   * preference defaults off, so `live` is silent until somebody opts in.
   * An unrecognised value is `off`, not `live`: a typo must not start sending,
   * and the mode is printed in /api/v1/health so the difference is visible.
   */
  /**
   * "Find Miley" (src/pet-find.ts): the Home Assistant Tractive entities casa may
   * switch. All three live in /opt/casa/.env only. Unset = that button reports
   * "not configured" instead of doing nothing. See docs/pet-find.md.
   */
  tractivePet: process.env.CASA_TRACTIVE_PET || 'miley',
  tractiveLive: process.env.CASA_TRACTIVE_LIVE_ENTITY || '',
  tractiveBuzzer: process.env.CASA_TRACTIVE_BUZZER_ENTITY || '',
  tractiveLed: process.env.CASA_TRACTIVE_LED_ENTITY || '',
  /**
   * The collar's full track from the Tractive cloud (src/tractive-history.ts).
   * HA only holds the latest position (~every 10 min); the cloud has a fix
   * about every 150 s. All three secrets live in /opt/casa/.env only. Unset
   * email or password = off (shown as `configured: false` on /api/v1/health).
   * The tracker id defaults to the one in the pet's `device_tracker.tracker_<id>`.
   */
  tractiveEmail: process.env.CASA_TRACTIVE_EMAIL || '',
  tractivePassword: process.env.CASA_TRACTIVE_PASSWORD || '',
  tractiveTracker: process.env.CASA_TRACTIVE_TRACKER || '',
  /** Poll gap (minutes) while Miley is out / not power saving, and while home / power saving. */
  tractiveHistoryActiveMin: num(process.env.CASA_TRACTIVE_HISTORY_ACTIVE_MIN, 2),
  tractiveHistoryMin: num(process.env.CASA_TRACTIVE_HISTORY_MIN, 10),
  placeAlerts: (process.env.CASA_PLACE_ALERTS ?? '') === '' ? 'live' as const
    : (['live', 'dry-run', 'off'] as const).find((m) => m === process.env.CASA_PLACE_ALERTS) ?? 'off',
  /**
   * Users who are NEVER told that a phone had its location turned off or came
   * back: not about anybody's phone, their own included, whatever their
   * switches say (Devon, 2026-12-30, for Vida). They are not offered that
   * switch either. (Nobody is ever told a phone is silent.) Comma separated casa users; set it
   * to `none` to exempt nobody. Every other notification is unaffected.
   */
  phoneAlertsNever: new Set((process.env.CASA_PHONE_ALERTS_NEVER || 'vida').split(',').map((u) => u.trim()).filter(Boolean)) as ReadonlySet<string>,
  /**
   * The ONE radius every place casa keeps is, applied on every write.
   *
   * 150 m is the smallest circle that reliably contains a building *and the
   * parking lot you arrive in*, which is what "being at the gym" means to a
   * person; with `locationExitMarginM` on top of it, it does not flap when a
   * parked phone's fix drifts. The interface never shows this number, never
   * offers it and never prints it in feet — see docs/design/map/proposal.md §4.
   *
   * Deliberately NOT a migration: existing rows keep the radius they have
   * until somebody edits them, because silently resizing a geofence a person
   * is relying on is a change they never asked for and cannot see.
   *
   * It is also the distance threshold a journey has to clear — travel means
   * ending up further from where you started than a place is wide — so there
   * is one number rather than two that drift.
   */
  placeRadiusM: num(process.env.CASA_PLACE_RADIUS_M, 150),

  /*
   * Asking a phone to report its position. See docs/design/map/plan.md §4c.
   *
   * Three limits, all enforced server-side, because the browser's are a
   * courtesy: a per-phone floor so one row cannot be hammered, a household
   * floor so a fast thumb down a list cannot fan out, and an hourly cap so a
   * loop that gets past both still cannot run all day. There is deliberately
   * no timer anywhere — casa must never poke anybody's phone in the
   * background, so every one of these is an answer to a tap.
   */
  /** Per phone: no second request inside this. */
  locateMinSec: num(process.env.CASA_LOCATE_MIN_SEC, 60),
  /** Across the whole household: no two requests inside this. */
  locateHouseholdMinSec: num(process.env.CASA_LOCATE_HOUSEHOLD_MIN_SEC, 20),
  /** Per phone, per rolling hour. */
  locateMaxPerHour: num(process.env.CASA_LOCATE_MAX_PER_HOUR, 20),

  /*
   * casa's OWN collector — the device credential and the ingest door.
   * See docs/design/collector/proposal.md §1 and §5.
   *
   * These are deliberately separate from the `location*` knobs above. Those
   * are process-global and also govern the Home Assistant path for the two
   * household members who are NOT collecting; tuning them for one dense
   * phone would change what is stored for people who gained nothing. These
   * only ever apply to a point arriving on /api/v1/ingest/location.
   */
  /** How long a minted device credential lives, refreshed on every use. */
  deviceCredDays: num(process.env.CASA_DEVICE_CRED_DAYS, 365),
  /** Live credentials per user. A phone re-mints on every foreground, and
   *  minting revokes the row it replaces, so this is only ever reached by
   *  something misbehaving. */
  deviceCredMax: num(process.env.CASA_DEVICE_CRED_MAX, 5),
  /** Requests per window, per principal, on the ingest route. ~12x the
   *  intended worst case: a phone drains at most ten chunks a minute. */
  ingestMaxPerWindow: num(process.env.CASA_INGEST_MAX_PER_WINDOW, 60),
  /** The window those requests are counted over, in seconds. */
  ingestWindowSec: num(process.env.CASA_INGEST_WINDOW_SEC, 300),
  /**
   * The speed between two consecutive fixes that means one of them is wrong.
   *
   * 1200 km/h is above any airliner and far above anything a phone in this
   * household does, so it refuses teleports — a cached fix from last week
   * stamped now, a coordinate transposed — without ruling on a flight.
   */
  ingestMaxKmh: num(process.env.CASA_INGEST_MAX_KMH, 1200),
  /**
   * The accuracy radius past which a fix is not a position.
   *
   * `locationPlaceAccuracyMax` (250 m) is a different question: a fix that
   * coarse is still stored and still drawn, it just may not change which
   * place somebody is at. A 10 km circle is not a place at all and belongs in
   * neither the trail nor the derivation.
   */
  ingestMaxAccuracyM: num(process.env.CASA_INGEST_MAX_ACCURACY_M, 10_000),
  /** How far back the refused-point counters look. A refusal is not routine
   *  — throttled and duplicate are not counted — so a day is the window a
   *  reader needs to see one. */
  ingestFaultWindowSec: num(process.env.CASA_INGEST_FAULT_WINDOW_SEC, 86_400),

  // Map tiles, fetched through our own proxy so the tile host sees casa's IP
  // and a viewport — never a browser, a session or a person.
  tileUrl: process.env.CASA_TILE_URL ?? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  /** Aerial imagery for the Satellite toggle. Esri World Imagery: no key. Note {y} before {x}. */
  tileSatUrl: process.env.CASA_TILE_SAT_URL
    ?? 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  /** Street-name overlay for satellite at high zoom. Same host as the imagery. Note {y} before {x}. */
  tileLabelUrl: process.env.CASA_TILE_LABEL_URL
    ?? 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
  tileCacheDays: num(process.env.CASA_TILE_CACHE_DAYS, 30),
  /** In-memory hot set in front of the disk tile cache, in MB. 0 turns it off. */
  tileMemMb: num(process.env.CASA_TILE_MEM_MB, 48),
  /** Cap on the on-disk tile cache, in MB; oldest-fetched tiles go first past it. 0 = no cap. */
  tileCacheMb: num(process.env.CASA_TILE_CACHE_MB, 1024),
  /** Keep the tiles around Home and the most visited places warm (small, bounded; src/tiles.ts). `off` disables. */
  tileWarm: (process.env.CASA_TILE_WARM ?? 'on') !== 'off',
  /** An honest UA with a contactable scale, per OSM's tile usage policy. */
  tileUa: process.env.CASA_TILE_UA ?? 'casa/0.1 (private homelab; 1 household)',
};

export function loadPolicy(path = env.policyPath): Policy {
  const policy = YAML.parse(readFileSync(path, 'utf8')) as Policy;
  const problems = validatePolicy(policy);
  if (problems.length) {
    throw new Error(`policy ${path} is invalid:\n  - ${problems.join('\n  - ')}`);
  }
  return policy;
}

/** The curated Home list. A display filter only — never a permission. */
export function loadFeatured(path = env.homePath): string[] {
  try {
    const doc = YAML.parse(readFileSync(path, 'utf8')) as { featured?: string[] };
    return doc.featured ?? [];
  } catch {
    return [];
  }
}

/**
 * The `tv:` block of config/home.yaml: how the TV box is reached (Wake-on-LAN is a harmless no-op now). Keys: box_mac ("aa:bb:cc:dd:ee:ff": enables Wake-on-LAN), box_broadcast
 * (the LAN broadcast address, default 255.255.255.255), box_ip (the box's own
 * address for a directed packet; default the launcher URL's IPv4 host),
 * box_waker (the LAN runner that sends the packet; default the first
 * CASA_CLAUDE_WAKE entry's waker). (box_sleep is gone: the box never suspends,
 * "Off" always asks it to turn the TV off.) A missing file or block is "none of it", not an error.
 */
export function loadTv(path = env.homePath): { box_mac?: unknown; box_broadcast?: unknown; box_ip?: unknown; box_waker?: unknown } {
  try {
    const doc = YAML.parse(readFileSync(path, 'utf8')) as { tv?: Record<string, unknown> } | null;
    return doc?.tv && typeof doc.tv === 'object' ? doc.tv : {};
  } catch {
    return {};
  }
}

/** Which entities the Lab panels read. House-specific, so not in the repo. */
export interface LabMap {
  drives: string[];
  prefixes: Record<string, string>;
  entities: Record<string, string>;
  patterns: Record<string, string>;
}

export function loadLab(path = env.labPath): LabMap {
  const doc = YAML.parse(readFileSync(path, 'utf8')) as Partial<LabMap>;
  return {
    drives: doc.drives ?? [],
    prefixes: doc.prefixes ?? {},
    entities: doc.entities ?? {},
    patterns: doc.patterns ?? {},
  };
}

/**
 * The handful of entity ids that code genuinely has to name, kept out of the
 * repo for the same reason the policy is: this one names a script that starts
 * an agent on the rack. Separate from loadLab() because the Lab map is a
 * panel-by-panel description and this is a flat handful.
 */
export function loadHouse(path = env.housePath): Record<string, unknown> {
  try {
    return (YAML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

export function loadUsers(path = env.usersPath): UserMapping[] {
  const doc = YAML.parse(readFileSync(path, 'utf8')) as { users?: UserMapping[] };
  return doc.users ?? [];
}
