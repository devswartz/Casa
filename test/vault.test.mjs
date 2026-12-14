/*
 * casa-vault (src/vault.ts, src/vault-routes.ts, docs/vault.md).
 *
 * A FAKE Vaultwarden (an injected fetch) serves prelogin, token and sync with
 * data encrypted exactly the way Bitwarden clients do it (PBKDF2 or Argon2id
 * master key, HKDF-stretched, AES-256-CBC + HMAC EncStrings, an RSA-wrapped
 * organisation key, per-item keys), so the real decryption runs. No `bw`, no
 * network. Checked: unlock, search, item info without values, one field,
 * TOTP, organisation items, idle re-lock, visible failures, and the routes'
 * auth, read-only surface, rate limit and value-free audit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, generateKeyPairSync, pbkdf2Sync, publicEncrypt, randomBytes, constants, argon2Sync, createHash } from 'node:crypto';
import Fastify from 'fastify';
import { Vault, VaultError, parseVaultConfig, totpNow, hkdfExpand32, masterKey } from '../dist/vault.js';
import { registerVaultRoutes, isAgentVaultPath, RATE } from '../dist/vault-routes.js';

const EMAIL = 'Casa-Reader@example.com';
const PASSWORD = 'correct horse battery staple';
const ITER = 1000;
const SECRETS = { gh: 'gh-pass-Zx81!', router: 'router-pass-Q7', pin: '4321', apiTok: 'tok-abcdef-123', note: 'line one\nline two\n', totp: 'JBSWY3DPEHPK3PXP' };

const enc = (plain, key) => {
  const iv = randomBytes(16);
  const c = createCipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  const data = Buffer.concat([c.update(Buffer.isBuffer(plain) ? plain : Buffer.from(plain, 'utf8')), c.final()]);
  const mac = createHmac('sha256', key.subarray(32, 64)).update(iv).update(data).digest();
  return `2.${iv.toString('base64')}|${data.toString('base64')}|${mac.toString('base64')}`;
};

function makeVault({ kdf = 0, password = PASSWORD } = {}) {
  const salt = EMAIL.toLowerCase();
  const mk = kdf === 0
    ? pbkdf2Sync(password, salt, ITER, 32, 'sha256')
    : argon2Sync('argon2id', { message: Buffer.from(password), nonce: createHash('sha256').update(salt).digest(), parallelism: 1, tagLength: 32, memory: 8 * 1024, passes: 2 });
  const stretched = Buffer.concat([hkdfExpand32(mk, 'enc'), hkdfExpand32(mk, 'mac')]);
  const userKey = randomBytes(64);
  const orgKey = randomBytes(64);
  const itemKey = randomBytes(64);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  const orgWrapped = `4.${publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, orgKey).toString('base64')}`;
  const u = (s) => enc(s, userKey);
  const sync = {
    Profile: { Key: enc(userKey, stretched), PrivateKey: u(der), Organizations: [{ Id: 'org1', Key: orgWrapped }] },
    Folders: [{ Id: 'f1', Name: u('Dev') }],
    Ciphers: [
      { Id: '11111111-1111-4111-8111-111111111111', Type: 1, FolderId: 'f1', Name: u('GitHub'), Notes: u(SECRETS.note),
        Login: { Username: u('devon'), Password: u(SECRETS.gh), Totp: u(`otpauth://totp/GH?secret=${SECRETS.totp}&digits=6`), Uris: [{ Uri: u('https://github.com/login') }] },
        Fields: [{ Name: u('api token'), Value: u(SECRETS.apiTok), Type: 1 }, { Name: u('user alias'), Type: 3, LinkedId: 100 }] },
      // An organisation item with its own item key.
      { Id: '22222222-2222-4222-8222-222222222222', Type: 1, OrganizationId: 'org1', Key: enc(itemKey, orgKey), Name: enc('Router admin', itemKey),
        Login: { Username: enc('admin', itemKey), Password: enc(SECRETS.router, itemKey), Uris: [] } },
      { Id: '33333333-3333-4333-8333-333333333333', Type: 3, Name: u('Visa'), Card: { Number: u('4111111111111111'), Code: u(SECRETS.pin) } },
      { Id: '44444444-4444-4444-8444-444444444444', Type: 1, Name: u('Dup'), Login: { Username: u('a') } },
      { Id: '55555555-5555-4555-8555-555555555555', Type: 1, Name: u('Dup'), Login: { Username: u('b') } },
      { Id: '66666666-6666-4666-8666-666666666666', Type: 1, Name: u('Old deleted'), DeletedDate: '2026-01-01T00:00:00Z', Login: { Password: u('gone') } },
    ],
  };
  return { sync, kdf };
}

/** The fake server. `mode`: ok | down | refuse | 401once. Every request is recorded (method + path, never compared to values here). */
function fakeServer(v, { clientId } = {}) {
  const calls = [];
  const state = { mode: 'ok', syncs: 0, logins: 0, lastForm: null };
  const f = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    if (state.mode === 'down') throw new TypeError('fetch failed: connect ECONNREFUSED');
    const json = (status, b) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/identity/accounts/prelogin') {
      return json(200, v.kdf === 0 ? { Kdf: 0, KdfIterations: ITER } : { kdf: 1, kdfIterations: 2, kdfMemory: 8, kdfParallelism: 1 });
    }
    if (u.pathname === '/identity/connect/token') {
      const form = new URLSearchParams(String(init.body));
      state.lastForm = form; state.logins++;
      if (state.mode === 'refuse') return json(400, { error: 'invalid_grant', error_description: 'Username or password is incorrect. Try again' });
      if (clientId && form.get('grant_type') !== 'client_credentials') return json(400, { error: 'invalid_grant' });
      // Vaultwarden: password grant needs exactly 'api offline_access'; client_credentials exactly 'api'.
      const want = form.get('grant_type') === 'password' ? 'api offline_access' : form.get('grant_type') === 'client_credentials' ? 'api' : null;
      if (form.get('scope') !== want) return json(400, { error: 'invalid_scope', error_description: `Scope (${form.get('scope')}) not supported` });
      if (state.mode === 'newdevice') return json(400, { error: 'invalid_grant', error_description: 'New device verification required' });
      if (state.mode === 'twofactor') return json(400, { error: 'invalid_grant', error_description: 'Two factor required.', TwoFactorProviders: ['1'] });
      return json(200, { access_token: `tok${state.logins}`, expires_in: 7200, token_type: 'Bearer' });
    }
    if (u.pathname === '/api/sync') {
      state.syncs++;
      if (state.mode === '401once') { state.mode = 'ok'; return json(401, { message: 'expired' }); }
      if (!/^Bearer tok\d+$/.test(init.headers?.authorization ?? '')) return json(401, {});
      return json(200, v.sync);
    }
    return json(404, {});
  };
  return { f, calls, state };
}

const cfg = (extra = {}) => () => ({ config: { server: 'https://vault.test', email: EMAIL, password: PASSWORD, ...extra }, problem: null });

function setup({ kdf = 0, password, config, idleMs = 600_000, syncMaxAgeMs = 60_000 } = {}) {
  const v = makeVault({ kdf, password });
  const srv = fakeServer(v, config?.client_id ? { clientId: true } : {});
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const vault = new Vault({ readConfig: config ? () => ({ config: { server: 'https://vault.test', email: EMAIL, password: PASSWORD, ...config }, problem: null }) : cfg(), fetch: srv.f, now: clock.now, idleMs, syncMaxAgeMs });
  return { vault, srv, clock };
}

test('TOTP: RFC 6238 vector and otpauth parameters', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
  assert.equal(totpNow(secret, 59_000), '287082');
  assert.equal(totpNow(`otpauth://totp/x?secret=${secret}&digits=8`, 59_000), '94287082');
  assert.equal(totpNow(`otpauth://totp/x?secret=${secret}&digits=8`, 1111111109_000), '07081804');
  assert.throws(() => totpNow('steam://ABC', 0), /Steam/);
});

test('config: missing, malformed and half-API-key files are refused with the reason', () => {
  assert.match(parseVaultConfig(null, 'secrets/vault.json').problem, /not configured.*secrets\/vault\.json/);
  assert.match(parseVaultConfig('{', 'x').problem, /not valid JSON/);
  assert.match(parseVaultConfig('{"server":"https://v","email":"e"}', 'x').problem, /lacks password/);
  assert.match(parseVaultConfig('{"server":"https://v","email":"e","password":"p","client_id":"user.1"}', 'x').problem, /only one of/);
  const ok = parseVaultConfig('{"server":"https://v/","email":"e","password":" p ","client_id":"user.1","client_secret":"s"}', 'x');
  assert.equal(ok.problem, null);
  assert.equal(ok.config.server, 'https://v');
  assert.equal(ok.config.password, ' p ', 'the master password is used exactly as written');
});

test('unlock (PBKDF2, password grant), search, item info without values, fields', async () => {
  const { vault, srv } = setup();
  const s = await vault.search('git');
  assert.deepEqual(s.items.map((i) => i.name), ['GitHub']);
  assert.equal(s.items[0].username, 'devon');
  assert.equal(s.items[0].folder, 'Dev');
  assert.equal(srv.state.lastForm.get('grant_type'), 'password');
  assert.notEqual(srv.state.lastForm.get('password'), PASSWORD, 'the password grant sends the hash, not the password');
  // URIs and usernames are searchable; deleted items are not.
  assert.equal((await vault.search('github.com')).total, 1);
  assert.equal((await vault.search('deleted')).total, 0);
  assert.equal((await vault.search('router')).items[0].id, '22222222-2222-4222-8222-222222222222');

  const info = await vault.info('github');
  assert.equal(info.id, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(info.uris, ['https://github.com/login']);
  for (const f of ['username', 'password', 'totp', 'notes', 'uri', 'api token', 'user alias']) assert.ok(info.fields.includes(f), f);
  const text = JSON.stringify(info);
  for (const v of Object.values(SECRETS)) assert.ok(!text.includes(v.trim()), 'item info carries no secret value');

  assert.equal((await vault.field('GitHub', 'password')).value, SECRETS.gh);
  assert.equal((await vault.field('11111111-1111-4111-8111-111111111111', 'notes')).value, SECRETS.note);
  assert.equal((await vault.field('GitHub', 'api token')).value, SECRETS.apiTok);
  assert.equal((await vault.field('GitHub', 'API Token')).value, SECRETS.apiTok, 'custom field names match case-insensitively when unique');
  assert.equal((await vault.field('GitHub', 'user alias')).value, 'devon', 'a linked field reads what it links to');
  assert.equal((await vault.field('GitHub', 'uri')).value, 'https://github.com/login');
  assert.match((await vault.field('GitHub', 'totp')).value, /^\d{6}$/);
  assert.equal((await vault.field('GitHub', 'totp')).value, totpNow(SECRETS.totp, 1_000_000));
  // Organisation item with its own key; a card.
  assert.equal((await vault.field('Router admin', 'password')).value, SECRETS.router);
  assert.equal((await vault.field('Visa', 'code')).value, SECRETS.pin);
});

test('ambiguous names, unknown items and missing fields are errors with the reason (and the candidates)', async () => {
  const { vault } = setup();
  await assert.rejects(vault.field('Dup', 'username'), (e) => e instanceof VaultError && e.status === 409 && /2 items are named "Dup"; use the id/.test(e.message) && e.matches.length === 2);
  assert.equal((await vault.field('55555555-5555-4555-8555-555555555555', 'username')).value, 'b');
  await assert.rejects(vault.info('Git'), (e) => e.status === 404 && /did you mean: 11111111/.test(e.message), 'a near name is suggested, never silently picked');
  await assert.rejects(vault.field('Router admin', 'totp'), (e) => e.status === 404 && e.code === 'empty_field' && /it has: username, password/.test(e.message));
  await assert.rejects(vault.field('GitHub', 'nope'), (e) => e.status === 404 && e.code === 'no_field');
  await assert.rejects(vault.search('  '), (e) => e.status === 400);
});

test('Argon2id accounts and API-key (client_credentials) logins', async () => {
  const { vault, srv } = setup({ kdf: 1, config: { client_id: 'user.abc', client_secret: 'sec' } });
  assert.equal((await vault.field('GitHub', 'password')).value, SECRETS.gh);
  assert.equal(srv.state.lastForm.get('grant_type'), 'client_credentials');
  assert.equal(srv.state.lastForm.get('client_id'), 'user.abc');
  assert.equal(srv.state.lastForm.get('password'), null);
});

test('the vault is only READ: prelogin, token and GET /api/sync, nothing else', async () => {
  const { vault, srv } = setup();
  await vault.search('git'); await vault.field('GitHub', 'password'); await vault.info('Visa');
  assert.deepEqual([...new Set(srv.calls)].sort(), ['GET /api/sync', 'POST /identity/accounts/prelogin', 'POST /identity/connect/token']);
});

test('state: re-syncs when stale, re-locks after idle, re-logs in on a 401', async () => {
  const { vault, srv, clock } = setup({ idleMs: 10 * 60_000, syncMaxAgeMs: 60_000 });
  await vault.search('git');
  assert.equal(srv.state.syncs, 1);
  await vault.search('git');
  assert.equal(srv.state.syncs, 1, 'a fresh copy is reused');
  clock.advance(61_000);
  await vault.search('git');
  assert.equal(srv.state.syncs, 2, 'older than a minute: synced again');
  assert.equal(srv.state.logins, 1, 'without logging in again');
  clock.advance(61_000);
  srv.state.mode = '401once';
  await vault.search('git');
  assert.equal(srv.state.logins, 2, 'a 401 on sync logs in again once');
  assert.equal(vault.status().unlocked, true);
  clock.advance(10 * 60_000 + 1);
  await vault.search('git');
  assert.equal(srv.state.logins, 3, 'idle past the limit: locked, so the next lookup unlocks from scratch');
  vault.lock();
  const st = vault.status();
  assert.equal(st.unlocked, false);
  assert.equal(st.items, null);
  vault.close();
});

test('failures are visible: unconfigured, unreachable, refused, wrong master password; a failed refresh never serves the old copy', async () => {
  const none = new Vault({ readConfig: () => parseVaultConfig(null, 'secrets/vault.json'), fetch: async () => { throw new Error('no call expected'); } });
  await assert.rejects(none.search('x'), (e) => e.status === 503 && e.code === 'not_configured' && /secrets\/vault\.json/.test(e.message));

  const { vault, srv, clock } = setup();
  srv.state.mode = 'down';
  await assert.rejects(vault.search('git'), (e) => e.status === 502 && e.code === 'unreachable' && /vault\.test.*ECONNREFUSED/.test(e.message));
  assert.match(vault.status().last_error.reason, /unreachable/);
  srv.state.mode = 'refuse';
  await assert.rejects(vault.search('git'), (e) => e.code === 'login_refused' && /incorrect/.test(e.message) && !e.message.includes(PASSWORD));
  srv.state.mode = 'ok';
  assert.equal((await vault.search('git')).total, 1);
  assert.equal(vault.status().last_error, null);
  clock.advance(61_000);
  srv.state.mode = 'down';
  await assert.rejects(vault.search('git'), (e) => e.code === 'unreachable');
  assert.equal(vault.status().unlocked, false, 'the stale copy was dropped, not served');

  const wrong = setup({ password: 'not the password' });
  await assert.rejects(wrong.vault.search('git'), (e) => e.code === 'unlock_failed' && /master password/.test(e.message));
});

// ------------------------------------------------------------------ routes ---

const SESSIONS = {
  mgr00000aaaa: { runner: 'workpc', role: 'manager', project: 'Casa' },
  wrk00000bbbb: { runner: 'workpc', role: 'worker', project: 'Casa' },
  phone000cccc: { runner: 'workpc', role: null, project: 'Casa' },
  other000dddd: { runner: 'ct105', role: 'worker', project: 'Casa' },
};

async function routes(o = {}) {
  const s = setup(o);
  const audits = [];
  const app = Fastify();
  let t = 0;
  registerVaultRoutes(app, {
    vault: s.vault, audit: { log: (e) => audits.push(e) },
    runnerFor: (h) => (h === 'Bearer casarun1.workpc.good' ? 'workpc' : h === 'Bearer casarun1.ct105.good' ? 'ct105' : null),
    session: (sid) => SESSIONS[sid] ?? null,
    now: () => t,
  });
  await app.ready();
  const post = (action, payload, auth = 'Bearer casarun1.workpc.good') => app.inject({ method: 'POST', url: `/api/v1/vault/agent/${action}`, payload, headers: auth ? { authorization: auth } : {} });
  return { ...s, app, audits, post, tick: (ms) => { t += ms; } };
}

test('routes: runner bearer required (404), team session of THAT runner required (403, audited)', async () => {
  const r = await routes();
  assert.equal((await r.post('search', { sid: 'wrk00000bbbb', q: 'git' }, null)).statusCode, 404);
  assert.equal((await r.post('search', { sid: 'wrk00000bbbb', q: 'git' }, 'Bearer casarun1.workpc.bad')).statusCode, 404);
  const phone = await r.post('item', { sid: 'phone000cccc', ref: 'GitHub', field: 'password' });
  assert.equal(phone.statusCode, 403);
  assert.match(phone.json().reason, /managers and workers/);
  const other = await r.post('item', { sid: 'other000dddd', ref: 'GitHub', field: 'password' });
  assert.equal(other.statusCode, 403, 'a session of another runner');
  assert.equal((await r.post('search', { q: 'git' })).statusCode, 403, 'no sid');
  assert.equal(r.audits.filter((a) => a.decision === 'deny').length, 3);
  assert.equal(r.srv.calls.length, 0, 'nothing reached the vault');
  await r.app.close();
});

test('routes: search, item info and one field; the audit names who and which item, never a value', async () => {
  const r = await routes();
  const s = await r.post('search', { sid: 'mgr00000aaaa', q: 'git' });
  assert.equal(s.statusCode, 200);
  assert.equal(s.headers['cache-control'], 'no-store');
  assert.deepEqual(s.json().items.map((i) => i.name), ['GitHub']);
  assert.equal(s.json().truncated, false);
  const info = await r.post('item', { sid: 'wrk00000bbbb', ref: 'GitHub' });
  assert.equal(info.statusCode, 200);
  assert.ok(info.json().fields.includes('password'));
  assert.equal(info.json().password, undefined);
  const pw = await r.post('item', { sid: 'wrk00000bbbb', ref: 'GitHub', field: 'password' });
  assert.equal(pw.statusCode, 200);
  assert.equal(pw.json().value, SECRETS.gh);
  await r.post('item', { sid: 'wrk00000bbbb', ref: 'GitHub', field: 'notes' });
  await r.post('item', { sid: 'wrk00000bbbb', ref: 'Router admin', field: 'password' });
  await r.post('item', { sid: 'wrk00000bbbb', ref: 'Visa', field: 'code' });

  const f = r.audits.find((a) => a.method === 'vault.field');
  assert.equal(f.user, 'runner:workpc/wrk00000 (worker · Casa)');
  assert.equal(f.target, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(f.params, { ref: 'GitHub', id: '11111111-1111-4111-8111-111111111111', name: 'GitHub', field: 'password' });
  assert.equal(r.audits.filter((a) => a.method === 'vault.field' && a.decision === 'allow').length, 4);
  const all = JSON.stringify(r.audits);
  for (const v of Object.values(SECRETS)) assert.ok(!all.includes(v.trim()), `audit holds no value (${v.slice(0, 3)}…)`);
  assert.ok(!all.includes(PASSWORD));
  await r.app.close();
});

test('routes: errors answer with the reason, never an empty list', async () => {
  const r = await routes();
  r.srv.state.mode = 'down';
  const s = await r.post('search', { sid: 'wrk00000bbbb', q: 'git' });
  assert.equal(s.statusCode, 502);
  assert.equal(s.json().error, 'unreachable');
  assert.match(s.json().reason, /unreachable/);
  assert.equal(s.json().items, undefined);
  assert.ok(r.audits.some((a) => a.method === 'vault.search' && a.decision === 'deny' && /unreachable/.test(a.reason)));
  r.srv.state.mode = 'ok';
  const amb = await r.post('item', { sid: 'wrk00000bbbb', ref: 'Dup', field: 'username' });
  assert.equal(amb.statusCode, 409);
  assert.equal(amb.json().matches.length, 2);
  assert.equal((await r.post('item', { sid: 'wrk00000bbbb' })).statusCode, 400);
  assert.equal((await r.post('search', { sid: 'wrk00000bbbb', q: 5 })).statusCode, 400);
  const st = await r.post('status', { sid: 'wrk00000bbbb' });
  assert.equal(st.statusCode, 200);
  assert.equal(st.json().configured, true);
  assert.ok(!JSON.stringify(st.json()).includes(PASSWORD));
  await r.app.close();
});

test('routes: read-only surface (POST lookups only) and the session hook exemption is exact', async () => {
  const r = await routes();
  for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    for (const a of ['search', 'item', 'status', 'items', '']) {
      const res = await r.app.inject({ method: m, url: `/api/v1/vault/agent/${a}`, headers: { authorization: 'Bearer casarun1.workpc.good' } });
      assert.equal(res.statusCode, 404, `${m} ${a}`);
    }
  }
  assert.equal(isAgentVaultPath('POST', '/api/v1/vault/agent/item'), true);
  assert.equal(isAgentVaultPath('POST', '/api/v1/vault/agent/item?x=1'), true);
  assert.equal(isAgentVaultPath('GET', '/api/v1/vault/agent/item'), false);
  assert.equal(isAgentVaultPath('POST', '/api/v1/vault/agent/items'), false);
  assert.equal(isAgentVaultPath('POST', '/api/v1/vault/agent'), false);
  await r.app.close();
});

test('routes: rate limited per session, with the reason; other sessions unaffected', async () => {
  const r = await routes();
  for (let i = 0; i < RATE.perSession; i++) assert.equal((await r.post('search', { sid: 'wrk00000bbbb', q: 'git' })).statusCode, 200);
  const over = await r.post('search', { sid: 'wrk00000bbbb', q: 'git' });
  assert.equal(over.statusCode, 429);
  assert.match(over.json().reason, /too many vault lookups/);
  assert.equal((await r.post('search', { sid: 'mgr00000aaaa', q: 'git' })).statusCode, 200);
  r.tick(RATE.windowMs);
  assert.equal((await r.post('search', { sid: 'wrk00000bbbb', q: 'git' })).statusCode, 200);
  await r.app.close();
});

test('masterKey: PBKDF2 matches a direct derivation', async () => {
  const k = await masterKey('pw', 'A@B.c', { kdf: 0, iterations: 5 });
  assert.deepEqual(k, pbkdf2Sync('pw', 'a@b.c', 5, 32, 'sha256'));
});

test('two-step and new-device logins give a clear, distinct reason', async () => {
  for (const [mode, code, re] of [['twofactor', 'two_factor', /two-step/], ['newdevice', 'new_device', /new device/]]) {
    const { vault, srv } = setup();
    srv.state.mode = mode;
    await assert.rejects(() => vault.search('x'), (e) => e.code === code && re.test(e.message) && /API key/.test(e.message));
  }
});

test('password grant uses scope "api offline_access" and client "web"', async () => {
  const { vault, srv } = setup();
  await vault.search('x');
  assert.equal(srv.state.lastForm.get('scope'), 'api offline_access');
  assert.equal(srv.state.lastForm.get('client_id'), 'web');
});
