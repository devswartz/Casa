/*
 * BILLING SAFETY. The whole reason this file exists.
 *
 * casa's runner drives Claude Code on a SUBSCRIPTION (a `claude setup-token`
 * OAuth token). It must never, under any circumstance, bill the API. Three
 * facts make that harder than it sounds, all verified on CT105 on 2026-12-01:
 *
 *   1. `ANTHROPIC_API_KEY` in the Claude Code process's environment SILENTLY
 *      BEATS `CLAUDE_CODE_OAUTH_TOKEN`. Nothing errors; the API is billed.
 *   2. The SDK's `options.env` REPLACES the child environment — so the safe
 *      thing is to build it from nothing, and the classic mistake
 *      (`{ ...process.env, ... }`) inherits whatever key happens to be lying
 *      around. casa's own `.env` holds one, for its in-app assistant.
 *   3. `~/.claude/settings.json` can name an `apiKeyHelper`, which is a second
 *      route to an API key that no environment check would see.
 *
 * So there are three locks, each tested:
 *
 *   - `forbiddenInParent()`  the runner REFUSES TO START if its own environment
 *                            carries any Anthropic credential or provider switch.
 *   - `buildSdkEnv()`        the child environment is built from scratch, from a
 *                            short allow-list, and re-checked before it leaves.
 *   - `checkAccount()` and   two gates on what Claude Code itself REPORTS. The
 *     `checkInit()`          first runs before any prompt is released (it costs
 *                            nothing — `accountInfo()` needs no model call); the
 *                            second checks the `system/init` message. Either one
 *                            failing aborts the session with a visible fault.
 *
 * No `process.env` spread appears anywhere in this package, and a test greps
 * the source to keep it that way.
 */

/** Exact names that must never reach Claude Code, nor be present in the runner. */
export const FORBIDDEN_NAMES = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  // Provider switches: each reroutes Claude Code off the subscription.
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  // A long-lived API key helper's cache TTL only matters if a helper exists;
  // its presence says somebody configured one for this process.
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
]);

/**
 * Any name matching this is refused too. Broader than the three the brief
 * names, on purpose: `ANTHROPIC_*` is the CLI's own namespace for credentials
 * and endpoints, and a rule the reader can hold in their head beats a list that
 * goes stale when a new variable appears.
 */
const FORBIDDEN_PATTERN = /^(ANTHROPIC_|AWS_BEARER_TOKEN_BEDROCK$|CLAUDE_CODE_USE_)/i;

export function isForbidden(name) {
  return FORBIDDEN_NAMES.includes(String(name).toUpperCase()) || FORBIDDEN_PATTERN.test(String(name));
}

/** Names in `env` that would make this runner unsafe to start. */
export function forbiddenInParent(env) {
  return Object.keys(env).filter((k) => env[k] !== undefined && isForbidden(k)).sort();
}

/**
 * Copied from the runner's own environment when present, and nothing else.
 * Enough for a shell, a locale and a temp dir on Linux, macOS and Windows.
 */
export const PARENT_ALLOW = Object.freeze([
  // POSIX
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR',
  // Windows. process.env is case-insensitive there; a plain object is not, so
  // the conventional spellings are listed.
  'SystemRoot', 'SystemDrive', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'PATHEXT', 'ComSpec', 'WINDIR',
  'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
]);

/** What an OAuth token from `claude setup-token` looks like. */
const OAUTH_TOKEN = /^sk-ant-oat\d*-[A-Za-z0-9_\-]{20,}$/;

/**
 * Pull the token out of a file's text. Accepts `CLAUDE_CODE_OAUTH_TOKEN=...`
 * (optionally `export`ed and quoted), or a bare token on its own line.
 *
 * REFUSES an API key (`sk-ant-api...`) — the one thing a token file must never
 * be — and anything else that is not shaped like an OAuth token. The token
 * itself never appears in an error message.
 */
export function parseTokenFile(text) {
  const s = String(text ?? '');
  const m = s.match(/CLAUDE_CODE_OAUTH_TOKEN\s*=\s*["']?([^"'\s]+)["']?/);
  const raw = (m ? m[1] : s.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? '').trim();
  if (!raw) throw new Error('token file holds no token');
  if (/^sk-ant-api/.test(raw)) throw new Error('token file holds an API KEY, not a subscription token — refusing');
  if (!OAUTH_TOKEN.test(raw)) throw new Error('token file does not hold an sk-ant-oat OAuth token — refusing');
  return raw;
}

/**
 * The child environment, from nothing.
 *
 * @param {object} o
 * @param {Record<string,string|undefined>} o.parent  the runner's own env (read-only)
 * @param {string} o.token                            the OAuth token
 * @param {string} [o.configDir]                      CLAUDE_CONFIG_DIR, if not the default
 * @param {Record<string,string>} [o.extra]           box-only additions from runner config
 * @param {string} [o.platform]                       process.platform, injectable
 */
export function buildSdkEnv({ parent, token, configDir, extra = {}, platform = process.platform }) {
  if (!OAUTH_TOKEN.test(String(token ?? ''))) throw new Error('buildSdkEnv: no valid OAuth token');
  const env = {};
  for (const name of PARENT_ALLOW) {
    if (parent[name] !== undefined && parent[name] !== '') env[name] = String(parent[name]);
  }
  const path = parent.PATH ?? parent.Path;
  if (!path) throw new Error('buildSdkEnv: the runner has no PATH');
  env[platform === 'win32' && parent.Path !== undefined && parent.PATH === undefined ? 'Path' : 'PATH'] = String(path);
  const home = parent.HOME ?? (platform === 'win32' ? parent.USERPROFILE : undefined);
  if (!home) throw new Error('buildSdkEnv: the runner has no HOME');
  env.HOME = String(home);
  if (configDir) env.CLAUDE_CONFIG_DIR = String(configDir);

  for (const [k, v] of Object.entries(extra)) {
    if (isForbidden(k)) throw new Error(`buildSdkEnv: config extraEnv may not set ${k}`);
    if (k === 'CLAUDE_CODE_OAUTH_TOKEN') throw new Error('buildSdkEnv: the token comes from tokenFile, not extraEnv');
    env[k] = String(v);
  }
  env.CLAUDE_CODE_OAUTH_TOKEN = token;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'casa-runner/0.1';

  // Belt and braces: whatever the code above becomes, this is what leaves.
  const leaked = Object.keys(env).filter(isForbidden);
  if (leaked.length) throw new Error(`buildSdkEnv: refusing, would pass ${leaked.join(', ')}`);
  return env;
}

/**
 * Gate 1 — before any prompt is released. `accountInfo()` is answered by the
 * Claude Code process from its own auth state and makes no model call, so a
 * misconfigured credential is caught for free.
 *
 * Returns null when safe, else `{ code, detail }`.
 */
export function checkAccount(info) {
  if (!info || typeof info !== 'object') return { code: 'preflight_unreadable', detail: 'accountInfo() returned nothing' };
  if (info.apiKeySource && info.apiKeySource !== 'none') {
    return { code: 'api_key_in_use', detail: `Claude Code reports apiKeySource=${info.apiKeySource}; this would bill the API` };
  }
  if (info.tokenSource !== 'CLAUDE_CODE_OAUTH_TOKEN') {
    return { code: 'wrong_credential', detail: `Claude Code reports tokenSource=${info.tokenSource ?? 'none'}, not the runner's OAuth token` };
  }
  if (info.apiProvider && info.apiProvider !== 'firstParty') {
    return { code: 'third_party_provider', detail: `Claude Code reports apiProvider=${info.apiProvider}` };
  }
  return null;
}

/**
 * Gate 2 — the `system/init` message. `apiKeySource` must be exactly "none".
 *
 * And the permission mode must be the one asked for. This box's
 * `~/.claude/settings.json` sets `defaultMode: bypassPermissions`; a session
 * started "normal (ask)" from the phone that silently came up in bypass would
 * be a different kind of fault but just as invisible, so it gets the same gate.
 */
export function checkInit(msg, wantMode) {
  if (!msg || msg.type !== 'system' || msg.subtype !== 'init') return { code: 'not_init', detail: 'expected system/init' };
  if (msg.apiKeySource !== 'none') {
    return { code: 'api_key_in_use', detail: `init reports apiKeySource=${msg.apiKeySource ?? '(missing)'}; aborted before it could bill` };
  }
  if (wantMode && msg.permissionMode !== wantMode) {
    return { code: 'permission_mode_mismatch', detail: `asked for ${wantMode}, Claude Code started in ${msg.permissionMode}` };
  }
  return null;
}
