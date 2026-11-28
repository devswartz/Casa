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

const num = (v: string | undefined, fallback: number) =>
  v === undefined || v === '' ? fallback : Number(v);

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

export const env = {
  port: num(process.env.CASA_PORT, 8080),
  host: process.env.CASA_HOST ?? '0.0.0.0',
  dataDir: process.env.CASA_DATA ?? '/data',
  policyPath: process.env.CASA_POLICY ?? '/app/config/policy.yaml',
  usersPath: process.env.CASA_USERS ?? '/app/config/users.yaml',
  homePath: process.env.CASA_HOME ?? '/app/config/home.yaml',
  labPath: process.env.CASA_LAB ?? '/app/config/lab.yaml',
  housePath: process.env.CASA_HOUSE ?? '/app/config/critical.yaml',
  /** Fixture mode: serve an invented house from this file, never a real one. */
  fixtureFile: process.env.CASA_FIXTURE_FILE ?? '',
  /** Password for the reviewer demo. Only honoured in fixture mode. */
  demoPassword: process.env.CASA_DEMO_PASSWORD ?? '',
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

  // Assistant
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? '',
  chatModel: process.env.CASA_CHAT_MODEL ?? 'claude-opus-5',
  chatDailyTokenCap: num(process.env.CASA_CHAT_DAILY_TOKEN_CAP, 2_000_000),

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
