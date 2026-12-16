/*
 * casa-vault's WRITE path (src/vault.ts create/update, src/vault-owned.ts,
 * src/vault-routes.ts add/set; docs/vault.md "Writing").
 *
 * A fake Vaultwarden keeps a real store: items casa creates are stored as
 * sent and come back in the next sync, so the round trip is proven by the
 * real DEcryption reading what the real ENcryption wrote. Checked: create in
 * the one editable collection (or "personal"), never a plain value on the
 * wire, folders, duplicate names refused, set only on recorded items (a
 * human item, even one carrying the marker, is refused before any request),
 * unchanged fields kept byte-for-byte, password history, nothing deletes,
 * reader stays read-only, writing off = 503 with lookups unaffected, audit and
 * answers carry no value, write rate limit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, generateKeyPairSync, pbkdf2Sync, publicEncrypt, randomBytes, constants, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Vault, VaultError, upstreamMessage, parseVaultConfig, hkdfExpand32, encryptSym, generatePassword, MARKER_FIELD } from '../dist/vault.js';
import { VaultOwned } from '../dist/vault-owned.js';
import { registerVaultRoutes, WRITE_RATE } from '../dist/vault-routes.js';

const EMAIL = 'claude-agent@example.com';
const PASSWORD = 'master pw for tests';
const ITER = 1000;
const USER_ID = 'user-7f3c';
const HUMAN_PW = 'human-secret-pw-91';
const NEW_PW = 'new-thr0waway "pw" $HOME';

const enc = (plain, key) => encryptSym(Buffer.isBuffer(plain) ? plain : Buffer.from(plain, 'utf8'), { enc: key.subarray(0, 32), mac: key.subarray(32, 64) });

function makeVault({ collections } = {}) {
  const mk = pbkdf2Sync(PASSWORD, EMAIL, ITER, 32, 'sha256');
  const stretched = Buffer.concat([hkdfExpand32(mk, 'enc'), hkdfExpand32(mk, 'mac')]);
  const userKey = randomBytes(64); const orgKey = randomBytes(64);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  const o = (s) => enc(s, orgKey);
  const sync = {
    profile: { id: USER_ID, key: enc(userKey, stretched), privateKey: enc(der, userKey), organizations: [{ id: 'org1', key: `4.${publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, orgKey).toString('base64')}` }] },
    folders: [{ id: 'f1', name: enc('Dev', userKey) }],
    collections: collections ?? [{ id: 'col1', organizationId: 'org1', name: o('Shared'), readOnly: false }, { id: 'col2', organizationId: 'org1', name: o('Family'), readOnly: true }],
    ciphers: [
      { id: 'human-1', type: 1, organizationId: 'org1', name: o('Router admin'), revisionDate: '2026-01-01T00:00:00Z',
        login: { username: o('admin'), password: o(HUMAN_PW), uris: [] },
        // A human copied the marker onto their own item: it must still be refused.
        fields: [{ type: 0, name: o(MARKER_FIELD), value: o('created by casa-vault (fake)') }] },
    ],
  };
  return { sync, orgKey, userKey };
}

/** Vaultwarden's err!() body: error / error_description empty, the reason in message, errorModel and validationErrors. */
const vwError = (m) => ({ message: m, error: '', error_description: '', validationErrors: { '': [m] }, errorModel: { message: m, object: 'error' }, exceptionMessage: null, exceptionStackTrace: null, innerExceptionMessage: null, object: 'error' });

function fakeServer(v) {
  const calls = []; const bodies = [];
  const state = { mode: 'ok', logins: 0 };
  const f = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (init.body) bodies.push(String(init.body));
    const json = (status, b) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/identity/accounts/prelogin') return json(200, { kdf: 0, kdfIterations: ITER });
    if (u.pathname === '/identity/connect/token') { state.logins++; return json(200, { access_token: `tok${state.logins}`, expires_in: 7200 }); }
    if (!/^Bearer tok\d+$/.test(init.headers?.authorization ?? '')) return json(401, {});
    if (u.pathname === '/api/sync') return json(200, v.sync);
    if (state.mode === 'forbid') return json(400, { message: 'You don\'t have permission to add an item to this collection' });
    // Like Vaultwarden 1.37: every cipher write must name its user (encryptedFor). Missing = a body Rocket
    // cannot parse (its catcher's nested {error:{...}}); someone else's id = Vaultwarden's own error shape.
    if (/^\/api\/ciphers/.test(u.pathname) && (method === 'POST' || method === 'PUT')) {
      const b = JSON.parse(init.body); const c = u.pathname === '/api/ciphers/create' ? b.cipher : b;
      if (!c?.encryptedFor) return json(422, { error: { code: 422, reason: 'Unprocessable Entity', description: 'The request was well-formed but was unable to be followed due to semantic errors.' } });
      if (c.encryptedFor !== USER_ID) return json(422, vwError('Invalid user cipher'));
    }
    const now = new Date().toISOString();
    if (method === 'POST' && u.pathname === '/api/folders') {
      const id = randomUUID(); v.sync.folders.push({ id, name: JSON.parse(init.body).name }); return json(200, { id });
    }
    if (method === 'POST' && (u.pathname === '/api/ciphers/create' || u.pathname === '/api/ciphers')) {
      const b = JSON.parse(init.body);
      const c = u.pathname === '/api/ciphers' ? b : b.cipher;
      if (u.pathname === '/api/ciphers/create' && (!c.organizationId || !b.collectionIds?.length)) return json(400, { message: 'collections required' });
      const id = randomUUID();
      v.sync.ciphers.push({ ...c, id, revisionDate: now, collectionIds: b.collectionIds ?? [] });
      return json(200, { id, revisionDate: now });
    }
    const m = /^\/api\/ciphers\/([^/]+)$/.exec(u.pathname);
    if (method === 'PUT' && m) {
      const i = v.sync.ciphers.findIndex((c) => c.id === m[1]);
      if (i < 0) return json(404, { message: 'not found' });
      const b = JSON.parse(init.body);
      if (b.lastKnownRevisionDate && b.lastKnownRevisionDate !== v.sync.ciphers[i].revisionDate) return json(400, { message: 'The client copy of this cipher is out of date.' });
      v.sync.ciphers[i] = { ...b, id: m[1], revisionDate: now };
      return json(200, { id: m[1] });
    }
    return json(404, {});
  };
  return { f, calls, bodies, state };
}

function setup({ collections, collection_id, writable = true } = {}) {
  const v = makeVault({ collections });
  const srv = fakeServer(v);
  const config = { server: 'https://vault.test', email: EMAIL, password: PASSWORD, ...(collection_id ? { collection_id } : {}) };
  const writer = new Vault({ writable, readConfig: () => ({ config, problem: null }), fetch: srv.f });
  const reader = new Vault({ readConfig: () => ({ config, problem: null }), fetch: srv.f });
  const dir = mkdtempSync(join(tmpdir(), 'vault-owned-'));
  const owned = new VaultOwned(join(dir, 'vault-created.json'));
  return { v, srv, writer, reader, owned, dir };
}

test('config: collection_id is read; writing helpers', () => {
  const c = parseVaultConfig('{"server":"https://v","email":"e","password":"p","collection_id":"personal"}', 'x');
  assert.equal(c.config.collection_id, 'personal');
  assert.equal(generatePassword().length, 24);
  assert.equal(generatePassword(40).length, 40);
  assert.notEqual(generatePassword(), generatePassword());
});

test('create: into the one editable collection, encrypted with the organisation key; the reader decrypts it', async () => {
  const { writer, reader, srv } = setup();
  const r = await writer.create({ name: 'Test account', username: 'tester', password: NEW_PW, uri: 'https://example.test', notes: 'throwaway' }, 'created by casa-vault for runner:x');
  assert.match(r.where, /Shared/);
  assert.ok(srv.calls.includes('POST /api/ciphers/create'));
  const wire = srv.bodies.join('\n');
  for (const plain of [NEW_PW, 'tester', 'Test account', 'https://example.test', 'throwaway']) assert.ok(!wire.includes(plain), `nothing plain on the wire: ${plain}`);
  assert.deepEqual(JSON.parse(srv.bodies.at(-1)).collectionIds, ['col1']);
  assert.equal(JSON.parse(srv.bodies.at(-1)).cipher.encryptedFor, USER_ID, 'Vaultwarden >= 1.34 refuses a cipher without encryptedFor (422)');
  assert.equal((await reader.field(r.id, 'password')).value, NEW_PW);
  assert.equal((await reader.field('Test account', 'username')).value, 'tester');
  assert.equal((await reader.field(r.id, 'uri')).value, 'https://example.test');
  assert.match((await reader.field(r.id, MARKER_FIELD)).value, /created by casa-vault/);
});

test('create: folders are found or made; personal vault; a duplicate name is refused', async () => {
  const { writer, reader, srv } = setup({ collection_id: 'personal' });
  const a = await writer.create({ name: 'Personal one', password: 'x1', folder: 'dev' }, 'm');
  assert.match(a.where, /personal/);
  assert.ok(srv.calls.includes('POST /api/ciphers'));
  assert.ok(!srv.calls.includes('POST /api/folders'), 'the existing folder "Dev" matched case-insensitively');
  await writer.create({ name: 'Other', folder: 'Test accounts' }, 'm');
  assert.ok(srv.calls.includes('POST /api/folders'));
  assert.equal((await reader.info('Other')).folder, 'Test accounts');
  await assert.rejects(writer.create({ name: 'router ADMIN' }, 'm'), (e) => e.status === 409 && e.code === 'exists' && /human-1/.test(e.message));
  await assert.rejects(writer.create({ name: '  ' }, 'm'), (e) => e.status === 400);
});

test('create: no editable collection, several, or a view-only one configured: refused with the choices', async () => {
  const none = setup({ collections: [{ id: 'col2', organizationId: 'org1', name: null, readOnly: true }] });
  await assert.rejects(none.writer.create({ name: 'X' }, 'm'), (e) => e.code === 'no_collection' && /may not edit any collection.*personal/.test(e.message));
  const two = setup({ collections: [{ id: 'a', organizationId: 'org1', readOnly: false }, { id: 'b', organizationId: 'org1', readOnly: false }] });
  await assert.rejects(two.writer.create({ name: 'X' }, 'm'), (e) => e.code === 'no_collection' && /set collection_id.*a .*b /.test(e.message));
  const ro = setup({ collection_id: 'col2' });
  await assert.rejects(ro.writer.create({ name: 'X' }, 'm'), (e) => e.code === 'bad_collection' && /only view/.test(e.message));
  for (const s of [none, two, ro]) assert.ok(!s.srv.calls.some((c) => c.startsWith('POST /api/ciphers')), 'nothing was written');
});

test('update: only owned items; human items refused before any write; unchanged fields kept; history kept', async () => {
  const { writer, reader, srv, owned } = setup();
  const r = await writer.create({ name: 'Mine', username: 'u1', password: 'first-pw', notes: 'n1' }, 'm');
  owned.add(r.id, r.name, 'test');

  const writes = () => srv.calls.filter((c) => c.startsWith('PUT') || c.startsWith('POST /api/ciphers')).length;
  const n = writes();
  await assert.rejects(writer.update('Router admin', { password: 'pwned' }, (id) => owned.has(id)), (e) => e.status === 403 && e.code === 'not_owned');
  await assert.rejects(writer.update('human-1', { notes: 'x' }, (id) => owned.has(id)), (e) => e.code === 'not_owned', 'the copied marker field does not make it ours');
  assert.equal(writes(), n, 'no write request for a refused update');
  assert.equal((await reader.field('Router admin', 'password')).value, HUMAN_PW);

  const u = await writer.update(r.id, { password: 'second-pw', uri: 'https://x.test' }, (id) => owned.has(id));
  assert.deepEqual(u.changed, ['password', 'uri']);
  reader.invalidate(); // what the route does after every write
  assert.equal((await reader.field(r.id, 'password')).value, 'second-pw');
  assert.equal((await reader.field(r.id, 'username')).value, 'u1', 'username kept');
  assert.equal((await reader.field(r.id, 'notes')).value, 'n1', 'notes kept');
  assert.match((await reader.field(r.id, MARKER_FIELD)).value, /^m$/, 'marker kept');
  const put = JSON.parse(srv.bodies.at(-1));
  assert.equal(put.passwordHistory.length, 1, 'the old password went into the history (encrypted)');
  assert.ok(put.lastKnownRevisionDate, 'the revision the change is based on is sent');
  const ren = await writer.update('Mine', { name: 'Mine 2', notes: '' }, (id) => owned.has(id));
  assert.equal(ren.name, 'Mine 2');
  reader.invalidate();
  await assert.rejects(reader.field(r.id, 'notes'), (e) => e.code === 'empty_field', 'notes cleared');
  await assert.rejects(writer.update(r.id, { name: 'Router admin' }, () => true), (e) => e.code === 'exists', 'a rename onto an existing name is refused');
  await assert.rejects(writer.update(r.id, {}, () => true), (e) => e.status === 400 && /nothing to change/.test(e.message));
  assert.ok(!srv.calls.some((c) => c.startsWith('DELETE')), 'nothing ever deletes');
});

test('the reader can never write, even when asked directly', async () => {
  const { reader, srv } = setup();
  await assert.rejects(reader.create({ name: 'X' }, 'm'), (e) => e.status === 403 && e.code === 'read_only');
  await assert.rejects(reader.update('Router admin', { notes: 'x' }, () => true), (e) => e.code === 'read_only');
  assert.equal(srv.calls.length, 0);
});

test('VaultOwned: record round trip; a malformed record refuses instead of guessing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-owned-'));
  const o = new VaultOwned(join(dir, 'v.json'), () => 0);
  assert.equal(o.has('x'), false);
  o.add('x', 'X', 'runner:ct105/abcd');
  assert.equal(o.has('x'), true);
  o.touch('x', 'X2');
  assert.equal(JSON.parse(readFileSync(join(dir, 'v.json'), 'utf8')).items.x.name, 'X2');
  writeFileSync(join(dir, 'v.json'), '{nope');
  assert.throws(() => o.has('x'), (e) => e instanceof VaultError && e.code === 'record_unreadable');
});

// ------------------------------------------------------------------ routes ---

const SESSIONS = {
  wrk00000bbbb: { runner: 'workpc', role: 'worker', project: 'Casa' },
  mgr00000aaaa: { runner: 'workpc', role: 'manager', project: 'Casa' },
  phone000cccc: { runner: 'workpc', role: null, project: 'Casa' },
};

async function routes(o = {}) {
  const s = setup(o);
  const audits = []; const app = Fastify(); let t = 0;
  registerVaultRoutes(app, {
    vault: s.reader, ...(o.noWriter ? {} : { writer: s.writer, owned: s.owned }), audit: { log: (e) => audits.push(e) },
    runnerFor: (h) => (h === 'Bearer casarun1.workpc.good' ? 'workpc' : null),
    session: (sid) => SESSIONS[sid] ?? null, now: () => t,
  });
  await app.ready();
  const post = (a, payload) => app.inject({ method: 'POST', url: `/api/v1/vault/agent/${a}`, payload, headers: { authorization: 'Bearer casarun1.workpc.good' } });
  return { ...s, app, audits, post, tick: (ms) => { t += ms; } };
}

test('routes: add then set; answers and audit name the item, never a value; set refuses human items', async () => {
  const r = await routes();
  const add = await r.post('add', { sid: 'wrk00000bbbb', name: 'Throwaway', username: 'qa', password: NEW_PW });
  assert.equal(add.statusCode, 200, add.body);
  const { id } = add.json();
  assert.equal(add.json().password, 'given');
  assert.equal(r.owned.has(id), true, 'recorded as casa-vault\'s');
  // The reader sees it at once (invalidated), via the read route.
  assert.equal((await r.post('item', { sid: 'wrk00000bbbb', ref: 'Throwaway', field: 'password' })).json().value, NEW_PW);

  const gen = await r.post('set', { sid: 'mgr00000aaaa', ref: id, generate: 32 });
  assert.equal(gen.statusCode, 200, gen.body);
  assert.deepEqual(gen.json().changed, ['password']);
  const pw = (await r.post('item', { sid: 'wrk00000bbbb', ref: id, field: 'password' })).json().value;
  assert.equal(pw.length, 32);

  const human = await r.post('set', { sid: 'wrk00000bbbb', ref: 'Router admin', password: 'pwned' });
  assert.equal(human.statusCode, 403);
  assert.equal(human.json().error, 'not_owned');
  const dup = await r.post('add', { sid: 'wrk00000bbbb', name: 'Router admin', password: 'x' });
  assert.equal(dup.statusCode, 409);

  const a = r.audits.find((x) => x.method === 'vault.add' && x.decision === 'allow');
  assert.deepEqual(a.params.fields.sort(), ['name', 'password', 'username']);
  assert.equal(a.target, id);
  assert.ok(r.audits.some((x) => x.method === 'vault.set' && x.decision === 'deny' && /not_owned/.test(x.reason)));
  const everything = JSON.stringify(r.audits) + add.body + gen.body + human.body + dup.body;
  for (const v of [NEW_PW, pw, 'pwned', HUMAN_PW, PASSWORD]) assert.ok(!everything.includes(v), 'no value in any answer or audit');
  await r.app.close();
});

test('routes: input checks; phone sessions refused; writing off is 503 and lookups still work', async () => {
  const r = await routes();
  assert.equal((await r.post('add', { sid: 'phone000cccc', name: 'X', password: 'p' })).statusCode, 403);
  assert.equal((await r.post('add', { sid: 'wrk00000bbbb', name: 'X', password: 'p', generate: true })).statusCode, 400);
  assert.equal((await r.post('add', { sid: 'wrk00000bbbb', name: 'X', password: '' })).statusCode, 400);
  assert.equal((await r.post('add', { sid: 'wrk00000bbbb', name: 'X', generate: 5 })).statusCode, 400);
  assert.equal((await r.post('add', { sid: 'wrk00000bbbb', password: 'p' })).statusCode, 400);
  assert.equal((await r.post('add', { sid: 'wrk00000bbbb', name: 7 })).statusCode, 400);
  assert.equal((await r.post('set', { sid: 'wrk00000bbbb', password: 'p' })).statusCode, 400);
  await r.app.close();

  const off = await routes({ noWriter: true });
  const res = await off.post('add', { sid: 'wrk00000bbbb', name: 'X', password: 'p' });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, 'write_off');
  assert.equal((await off.post('search', { sid: 'wrk00000bbbb', q: 'router' })).statusCode, 200);
  assert.equal((await off.post('status', { sid: 'wrk00000bbbb' })).json().write.configured, false);
  await off.app.close();

  // A writer whose file is missing: 503 with the reason; reader untouched.
  const s = setup();
  const app = Fastify();
  const noFile = new Vault({ writable: true, readConfig: () => ({ config: null, problem: 'writing to the vault is off on this server (no secrets/vault-write.json); see docs/vault.md' }) });
  registerVaultRoutes(app, { vault: s.reader, writer: noFile, owned: s.owned, audit: { log() {} }, runnerFor: () => 'workpc', session: (sid) => SESSIONS[sid] ?? null });
  await app.ready();
  const x = await app.inject({ method: 'POST', url: '/api/v1/vault/agent/add', payload: { sid: 'wrk00000bbbb', name: 'X', password: 'p' }, headers: { authorization: 'Bearer x' } });
  assert.equal(x.statusCode, 503);
  assert.match(x.json().reason, /vault-write\.json/);
  const st = await app.inject({ method: 'POST', url: '/api/v1/vault/agent/status', payload: { sid: 'wrk00000bbbb' }, headers: { authorization: 'Bearer x' } });
  assert.equal(st.json().configured, true);
  assert.equal(st.json().write.configured, false);
  assert.match(st.json().write.problem, /vault-write\.json/);
  await app.close();
});

test('routes: a vault that refuses the write says why; writes are rate limited separately', async () => {
  const r = await routes();
  r.srv.state.mode = 'forbid';
  const no = await r.post('add', { sid: 'wrk00000bbbb', name: 'X', password: 'p' });
  assert.equal(no.statusCode, 502);
  assert.match(no.json().reason, /permission/);
  r.srv.state.mode = 'ok';
  let last;
  for (let i = 0; i < WRITE_RATE.perSession; i++) last = await r.post('add', { sid: 'wrk00000bbbb', name: `n${i}`, generate: true });
  assert.equal(last.statusCode, 429, 'the refused add counted too');
  assert.match(last.json().reason, /too many vault writes/);
  assert.equal((await r.post('search', { sid: 'wrk00000bbbb', q: 'n1' })).statusCode, 200, 'lookups are not affected');
  r.tick(WRITE_RATE.windowMs);
  assert.equal((await r.post('add', { sid: 'wrk00000bbbb', name: 'later', generate: true })).statusCode, 200);
  await r.app.close();
});

test('errors: the vault\'s reason is told, never [object Object], never the request', async () => {
  // Rocket's catcher (a body it could not parse), Vaultwarden's err!(), OAuth, validation errors, plain text.
  assert.equal(upstreamMessage({ error: { code: 422, reason: 'Unprocessable Entity', description: 'The request was well-formed but was unable to be followed due to semantic errors.' } }),
    '422 Unprocessable Entity: The request was well-formed but was unable to be followed due to semantic errors.');
  assert.equal(upstreamMessage(vwError('Invalid user cipher')), 'Invalid user cipher');
  assert.equal(upstreamMessage({ error: 'invalid_grant', error_description: 'Username or password is incorrect.' }), 'Username or password is incorrect.; invalid_grant');
  assert.equal(upstreamMessage({ message: 'The model state is invalid.', validationErrors: { 'Cipher.Name': ['The field Name must be a string with a maximum length of 1000.'] } }),
    'The model state is invalid.; Cipher.Name: The field Name must be a string with a maximum length of 1000.');
  assert.equal(upstreamMessage(null, 'Bad Gateway'), 'Bad Gateway');
  assert.equal(upstreamMessage({}), '');
  assert.ok(upstreamMessage({ message: 'x'.repeat(1000) }).length <= 300);

  // End to end: a 422 from the parser reaches the caller as words, and the sent values are not in it.
  const { srv } = setup();
  const realF = srv.f;
  const w = new Vault({ writable: true, readConfig: () => ({ config: { server: 'https://vault.test', email: EMAIL, password: PASSWORD }, problem: null }),
    fetch: (url, init = {}) => (init.method === 'POST' && new URL(url).pathname === '/api/ciphers/create'
      ? Promise.resolve(new Response(JSON.stringify({ error: { code: 422, reason: 'Unprocessable Entity', description: 'semantic errors' } }), { status: 422 }))
      : realF(url, init)) });
  await assert.rejects(w.create({ name: 'Err test', password: NEW_PW }, 'm'), (e) => {
    assert.ok(e instanceof VaultError);
    assert.match(e.message, /answered 422 during create: 422 Unprocessable Entity: semantic errors/);
    assert.ok(!/object Object/.test(e.message) && !e.message.includes(NEW_PW) && !e.message.includes('2.'));
    return true;
  });
});
