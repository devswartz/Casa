/*
 * BILLING SAFETY: the env builder and both gates.
 *
 * Every token here is synthetic. The property these defend: nothing this
 * runner launches can ever be billed to the API rather than the subscription.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORBIDDEN_NAMES, buildSdkEnv, checkAccount, checkInit, forbiddenInParent, isForbidden, parseTokenFile,
} from '../src/safety.mjs';
import { TOKEN } from './fake-sdk.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** A parent env that has everything wrong with it at once. */
const DIRTY = {
  PATH: '/usr/bin:/bin', HOME: '/home/agent', LANG: 'C.UTF-8',
  ANTHROPIC_API_KEY: 'sk-ant-api03-synthetic', ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'https://example.invalid',
  CLAUDE_CODE_USE_BEDROCK: '1', AWS_SECRET_ACCESS_KEY: 'nope', CASA_HA_TOKEN: 'house', GITHUB_TOKEN: 'gh',
  SECRET_SAUCE: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-' + 'Z'.repeat(40),
};

test('the three named variables, and the provider switches, are forbidden', () => {
  for (const n of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'anthropic_api_key']) {
    assert.ok(isForbidden(n), `${n} should be forbidden`);
  }
  for (const n of ['PATH', 'HOME', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'LANG']) assert.ok(!isForbidden(n), `${n} wrongly forbidden`);
  assert.ok(FORBIDDEN_NAMES.length >= 3);
});

test('the runner refuses to start with a credential in its own environment', () => {
  const bad = forbiddenInParent(DIRTY);
  assert.deepEqual(bad, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK']);
  assert.deepEqual(forbiddenInParent({ PATH: '/bin', HOME: '/h' }), []);
});

test('the child env is built from scratch: allow-list in, everything else out', () => {
  const env = buildSdkEnv({ parent: DIRTY, token: TOKEN, platform: 'linux' });
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_AGENT_SDK_CLIENT_APP', 'CLAUDE_CODE_OAUTH_TOKEN', 'HOME', 'LANG', 'PATH']);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN, 'the token comes from the token file, not the parent env');
  for (const k of Object.keys(env)) assert.ok(!isForbidden(k), `${k} leaked`);
  for (const leak of ['CASA_HA_TOKEN', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SECRET_SAUCE']) assert.equal(env[leak], undefined);
});

test('CLAUDE_CONFIG_DIR is set only when asked for', () => {
  assert.equal(buildSdkEnv({ parent: DIRTY, token: TOKEN }).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(buildSdkEnv({ parent: DIRTY, token: TOKEN, configDir: '/x' }).CLAUDE_CONFIG_DIR, '/x');
});

test('extraEnv from config cannot smuggle a credential or a second token', () => {
  assert.throws(() => buildSdkEnv({ parent: DIRTY, token: TOKEN, extra: { ANTHROPIC_API_KEY: 'x' } }), /may not set ANTHROPIC_API_KEY/);
  assert.throws(() => buildSdkEnv({ parent: DIRTY, token: TOKEN, extra: { ANTHROPIC_BASE_URL: 'x' } }), /may not set/);
  assert.throws(() => buildSdkEnv({ parent: DIRTY, token: TOKEN, extra: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } }), /tokenFile/);
  assert.equal(buildSdkEnv({ parent: DIRTY, token: TOKEN, extra: { NO_COLOR: '1' } }).NO_COLOR, '1');
});

test('Windows: Path/USERPROFILE are honoured', () => {
  const env = buildSdkEnv({ parent: { Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\d', SystemRoot: 'C:\\Windows', APPDATA: 'C:\\a' }, token: TOKEN, platform: 'win32' });
  assert.equal(env.Path, 'C:\\Windows');
  assert.equal(env.HOME, 'C:\\Users\\d');
  assert.equal(env.SystemRoot, 'C:\\Windows');
});

test('no token, or no PATH/HOME, is an error rather than a guess', () => {
  assert.throws(() => buildSdkEnv({ parent: DIRTY, token: '' }), /OAuth token/);
  assert.throws(() => buildSdkEnv({ parent: DIRTY, token: 'sk-ant-api03-' + 'x'.repeat(40) }), /OAuth token/);
  assert.throws(() => buildSdkEnv({ parent: { HOME: '/h' }, token: TOKEN }), /PATH/);
  assert.throws(() => buildSdkEnv({ parent: { PATH: '/b' }, token: TOKEN, platform: 'linux' }), /HOME/);
});

test('the token file parser takes an OAuth token and refuses an API key', () => {
  assert.equal(parseTokenFile(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`), TOKEN);
  assert.equal(parseTokenFile(`export CLAUDE_CODE_OAUTH_TOKEN="${TOKEN}"`), TOKEN);
  assert.equal(parseTokenFile(`# a comment\n${TOKEN}\n`), TOKEN);
  assert.throws(() => parseTokenFile('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-api03-' + 'x'.repeat(40)), /API KEY/);
  assert.throws(() => parseTokenFile('sk-ant-api03-' + 'x'.repeat(40)), /API KEY/);
  assert.throws(() => parseTokenFile(''), /no token/);
  assert.throws(() => parseTokenFile('hello'), /sk-ant-oat/);
  // The token never appears in an error.
  try { parseTokenFile('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oatZZsecretish'); } catch (e) { assert.doesNotMatch(e.message, /secretish/); }
});

test('gate 1 (accountInfo, before any prompt): only the runner token, no API key, first party', () => {
  assert.equal(checkAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' }), null);
  assert.equal(checkAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' }), null);
  assert.equal(checkAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'ANTHROPIC_API_KEY' }).code, 'api_key_in_use');
  assert.equal(checkAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'apiKeyHelper' }).code, 'api_key_in_use');
  // The real ~/.claude/.credentials.json login reports no tokenSource: that is
  // a DIFFERENT credential than the one this runner was given, so refuse.
  assert.equal(checkAccount({ subscriptionType: 'Claude Max', apiProvider: 'firstParty' }).code, 'wrong_credential');
  assert.equal(checkAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'bedrock' }).code, 'third_party_provider');
  assert.equal(checkAccount(undefined).code, 'preflight_unreadable');
});

test('gate 2 (system/init): apiKeySource must be exactly "none", and the mode the one asked for', () => {
  const init = (o) => ({ type: 'system', subtype: 'init', apiKeySource: 'none', permissionMode: 'default', ...o });
  assert.equal(checkInit(init({}), 'default'), null);
  assert.equal(checkInit(init({ apiKeySource: 'ANTHROPIC_API_KEY' }), 'default').code, 'api_key_in_use');
  assert.equal(checkInit(init({ apiKeySource: undefined }), 'default').code, 'api_key_in_use', 'missing is not "none"');
  assert.equal(checkInit(init({ apiKeySource: '/login managed key' }), 'default').code, 'api_key_in_use');
  // This box's settings.json defaults to bypassPermissions. A phone session
  // asked for "default" must not come up in bypass unnoticed.
  assert.equal(checkInit(init({ permissionMode: 'bypassPermissions' }), 'default').code, 'permission_mode_mismatch');
  assert.equal(checkInit(init({ permissionMode: 'bypassPermissions' }), 'bypassPermissions'), null);
  assert.equal(checkInit({ type: 'assistant' }, 'default').code, 'not_init');
});

test('nothing in this package spreads process.env', () => {
  const srcDir = join(here, '..', 'src');
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 6, `expected to scan the runner source, found ${files.length}`);
  for (const f of files) {
    const text = readFileSync(join(srcDir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(text, /\.\.\.\s*process\.env/, `${f} spreads process.env`);
    assert.doesNotMatch(text, /Object\.assign\([^)]*process\.env/, `${f} copies process.env`);
    assert.doesNotMatch(text, /env:\s*process\.env/, `${f} passes process.env through`);
  }
});
