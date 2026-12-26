/*
 * casa-vault on the runner (src/vault.mjs, scripts/casa-vault; casa docs/vault.md).
 * A real local HTTP server plays casa's /api/v1/vault/agent/* routes; the
 * real relay listens on 127.0.0.1; the real bash script runs against it.
 * Checked: per-session tokens, GET-only, the runner's bearer + sid added by
 * the relay (never seen by the session), exact values on stdout and reasons
 * on stderr, nothing written to disk, the env and PATH a team session gets,
 * and vault_search for managers only (names, never values).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultRelay, installCli, sessionVaultEnv, vaultAdd, vaultSearch, SCRIPT_SRC } from '../src/vault.mjs';
import { Team } from '../src/team.mjs';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/casa-vault', import.meta.url));
const AUTH = 'Bearer casarun1.workpc.' + 'x'.repeat(40);
const VALUE = 'p@ss word\twith "quotes" $HOME `x`\nsecond line 123';
const closers = [];
after(() => { for (const c of closers) c(); });

/** A fake casa: records each request (path, auth, JSON body). */
async function fakeCasa() {
  const seen = [];
  const state = { down: false };
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const json = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      seen.push({ method: req.method, path: req.url, auth: req.headers.authorization, json });
      const send = (code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (state.down) return send(502, { error: 'unreachable', reason: 'the vault (vault.test) is unreachable during sync: ECONNREFUSED' });
      if (req.url === '/api/v1/vault/agent/status') return send(200, { configured: true, problem: null, unlocked: true, items: 3, synced_at: 0, idle_lock_seconds: 600, last_error: null });
      if (req.url === '/api/v1/vault/agent/search') {
        if (json.q === 'none') return send(200, { items: [], total: 0, truncated: false });
        return send(200, { items: [{ id: 'id-1', name: 'GitHub', type: 'login', username: 'devon', folder: 'Dev' }], total: 1, truncated: false });
      }
      if (req.url === '/api/v1/vault/agent/item') {
        if (json.ref === 'Dup') return send(409, { error: 'ambiguous', reason: '2 items are named "Dup"; use the id', matches: [{ id: 'd1', name: 'Dup', type: 'login', username: 'a' }, { id: 'd2', name: 'Dup', type: 'login', username: 'b' }] });
        if (json.ref !== 'GitHub' && json.ref !== 'id-1') return send(404, { error: 'not_found', reason: `no item named or with id "${json.ref}"` });
        if (!json.field) return send(200, { id: 'id-1', name: 'GitHub', type: 'login', username: 'devon', folder: 'Dev', uris: ['https://github.com'], organization: false, fields: ['username', 'password', 'api token'] });
        if (json.field === 'password') return send(200, { id: 'id-1', name: 'GitHub', field: 'password', value: VALUE });
        if (json.field === 'api token') return send(200, { id: 'id-1', name: 'GitHub', field: 'api token', value: 'tok-1' });
        return send(404, { error: 'no_field', reason: `"GitHub" has no field "${json.field}"; it has: username, password, api token` });
      }
      if (req.url === '/api/v1/vault/agent/add') {
        if (json.name === 'GitHub') return send(409, { error: 'exists', reason: 'an item named "GitHub" already exists (id-1)', matches: [{ id: 'id-1', name: 'GitHub', type: 'login', username: 'devon' }] });
        return send(200, { id: 'new-1', name: json.name, where: 'collection "Shared"', folder: json.folder ?? null, password: json.generate ? 'generated' : json.password !== undefined ? 'given' : 'none' });
      }
      if (req.url === '/api/v1/vault/agent/set') {
        if (json.ref === 'GitHub') return send(403, { error: 'not_owned', reason: '"GitHub" (id-1) was not created by casa-vault; casa-vault changes only items it created' });
        const changed = ['name', 'username', 'password', 'uri', 'notes', 'folder'].filter((k) => k in json || (k === 'password' && json.generate));
        return send(200, { id: 'new-1', name: json.name ?? 'Thing', changed, ...(json.generate ? { password: 'generated' } : {}) });
      }
      return send(404, { error: 'not_found' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => srv.close());
  return { seen, state, base: `http://127.0.0.1:${srv.address().port}` };
}

async function setup() {
  const casa = await fakeCasa();
  const relay = new VaultRelay({ casa: () => ({ base: casa.base, auth: AUTH }) });
  await relay.start();
  closers.push(() => relay.stop());
  return { casa, relay };
}

/** Run scripts/casa-vault with a session's env, in an empty directory (async: the relay lives in this process). */
function run(args, env) {
  const cwd = mkdtempSync(join(tmpdir(), 'casa-vault-cli-'));
  return new Promise((resolve) => {
    const p = spawn('bash', [SCRIPT, ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, ...env } });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (c) => { stdout += c; }); p.stderr.on('data', (c) => { stderr += c; });
    p.on('close', (status) => resolve({ status, stdout, stderr, cwd, files: readdirSync(cwd) }));
  });
}

test('relay: one token per session, only while that session is valid; GET only; the session never sees the runner bearer', async () => {
  const { casa, relay } = await setup();
  const e1 = relay.envFor('wrk00000aaaa');
  assert.match(e1.CASA_VAULT_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(e1.CASA_VAULT_TOKEN, /^wrk00000aaaa\.[0-9a-f]{48}$/);
  assert.equal(relay.envFor('wrk00000aaaa').CASA_VAULT_TOKEN, e1.CASA_VAULT_TOKEN, 'stable for the same session');
  assert.notEqual(relay.envFor('wrk11111bbbb').CASA_VAULT_TOKEN, e1.CASA_VAULT_TOKEN);
  assert.ok(!JSON.stringify(e1).includes('casarun1'));
  const get = (path, tok = e1.CASA_VAULT_TOKEN, method = 'GET') => fetch(`${e1.CASA_VAULT_URL}${path}`, { method, headers: { authorization: `Bearer ${tok}` } });
  assert.equal((await get('/search?q=git', 'f'.repeat(48))).status, 401);
  assert.equal((await get('/search?q=git', e1.CASA_VAULT_TOKEN, 'POST')).status, 405);
  const ok = await get('/search?q=git');
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'id-1\tGitHub\tlogin\tdevon\tDev\n');
  const last = casa.seen.at(-1);
  assert.deepEqual(last, { method: 'POST', path: '/api/v1/vault/agent/search', auth: AUTH, json: { sid: 'wrk00000aaaa', q: 'git' } });
  assert.equal((await get('/search?q=git', e1.CASA_VAULT_TOKEN.replace('wrk00000aaaa', 'wrk11111bbbb'))).status, 401, 'a proof is good for its own sid only');
  relay.o.valid = (sid) => sid !== 'wrk00000aaaa';
  assert.equal((await get('/search?q=git')).status, 401, 'over when the session is');
  assert.equal(new VaultRelay({ casa: () => ({}) }).envFor('x').CASA_VAULT_URL, undefined, 'no relay running: no env');
});

test('casa-vault: get --field prints exactly the value (no newline) and writes nothing to disk', async () => {
  const { casa, relay } = await setup();
  const env = relay.envFor('wrk00000aaaa');
  const r = await run(['get', 'GitHub', '--field', 'password'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, VALUE);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.files, []);
  assert.deepEqual(casa.seen.at(-1).json, { sid: 'wrk00000aaaa', ref: 'GitHub', field: 'password' });
  const custom = await run(['get', 'id-1', '--field=api token'], env);
  assert.equal(custom.stdout, 'tok-1');
  // The token is not on curl's command line (it goes in on stdin).
  assert.doesNotMatch(await import('node:fs').then((fs) => fs.readFileSync(SCRIPT, 'utf8')).then((t) => t.match(/curl [^\n]*/)[0]), /CASA_VAULT_TOKEN|\$tok/);
});

test('casa-vault add: the secret goes from stdin, a file or an env var into casa\'s body, never onto argv or stdout; nothing on disk', async () => {
  const { casa, relay } = await setup();
  const env = relay.envFor('wrk00000aaaa');
  const SECRET = 'S3cret "pw" $HOME `x` &a=b+c%20';
  // stdin, with the trailing newline `echo` adds: dropped.
  const r = await new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), 'casa-vault-cli-'));
    const p = spawn('bash', [SCRIPT, 'add', '--name', 'Test acct', '--username', 'qa', '--uri', 'https://x.test', '--folder', 'QA', '--notes', 'throwaway', '--password-stdin'], { cwd, env: { PATH: process.env.PATH, HOME: cwd, ...env } });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (c) => { stdout += c; }); p.stderr.on('data', (c) => { stderr += c; });
    p.stdin.end(`${SECRET}\n`);
    p.on('close', (status) => resolve({ status, stdout, stderr, files: readdirSync(cwd) }));
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'id: new-1\nname: Test acct\nin: collection "Shared"\nfolder: QA\npassword: stored\n');
  assert.deepEqual(r.files, []);
  assert.deepEqual(casa.seen.at(-1), { method: 'POST', path: '/api/v1/vault/agent/add', auth: AUTH, json: { sid: 'wrk00000aaaa', name: 'Test acct', username: 'qa', password: SECRET, uri: 'https://x.test', notes: 'throwaway', folder: 'QA' } });
  // A file (and a notes file), byte for byte.
  const d = mkdtempSync(join(tmpdir(), 'casa-vault-pw-'));
  writeFileSync(join(d, 'pw'), SECRET); writeFileSync(join(d, 'notes'), 'line 1\nline 2\n');
  const f = await run(['add', '--name', 'From file', '--password-file', join(d, 'pw'), '--notes-file', join(d, 'notes')], env);
  assert.equal(f.status, 0, f.stderr);
  assert.equal(casa.seen.at(-1).json.password, SECRET);
  assert.equal(casa.seen.at(-1).json.notes, 'line 1\nline 2\n');
  assert.ok(!f.stdout.includes(SECRET));
  // An environment variable of the calling shell.
  const e = await run(['add', '--name', 'From env', '--password-env', 'MY_PW'], { ...env, MY_PW: SECRET });
  assert.equal(e.status, 0, e.stderr);
  assert.equal(casa.seen.at(-1).json.password, SECRET);
  assert.ok(!(e.stdout + e.stderr).includes(SECRET));
  // Generated: no secret leaves the shell at all.
  const g = await run(['add', '--name', 'Gen', '--generate=32'], env);
  assert.equal(g.status, 0, g.stderr);
  assert.deepEqual(casa.seen.at(-1).json, { sid: 'wrk00000aaaa', name: 'Gen', generate: 32 });
  assert.match(g.stdout, /password: generated \(read it with: casa-vault get new-1 --field password\)/);
  const g2 = await run(['add', '--name', 'Gen2', '--generate'], env);
  assert.equal(casa.seen.at(-1).json.generate, true, g2.stderr);
});

test('casa-vault add/set: refusals and usage errors, with the reason; nothing sent', async () => {
  const { casa, relay } = await setup();
  const env = relay.envFor('wrk00000aaaa');
  const n = casa.seen.length;
  for (const [args, re] of [
    [['add', '--name', 'X', '--password', 'hunter2'], /never goes on the command line/],
    [['add', '--name', 'X', '--password=hunter2'], /never goes on the command line/],
    [['add', '--username', 'u', '--generate'], /add needs --name/],
    [['add', '--name', 'X', '--generate', '--password-stdin'], /one way only/],
    [['add', '--name', 'X', '--generate=abc'], /12 to 128/],
    [['add', '--name', 'X', '--password-env', 'bad name'], /variable NAME/],
    [['set', 'Thing'], /nothing to change/],
    [['set', '--username', 'u'], /set which item/],
    [['add', '--name', 'X', 'extra'], /unexpected argument/],
  ]) {
    const r = await run(args, env);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
    assert.ok(!r.stderr.includes('hunter2'), 'the refused secret is not echoed');
  }
  assert.equal((await run(['add', '--name', 'X', '--password-env', 'UNSET_PW'], env)).status, 1);
  assert.equal((await run(['add', '--name', 'X', '--password-file', '/nonexistent/pw'], env)).status, 1);
  assert.equal(casa.seen.length, n, 'nothing reached casa');
  const dup = await run(['add', '--name', 'GitHub', '--generate'], env);
  assert.equal(dup.status, 1);
  assert.match(dup.stderr, /already exists \(id-1\) \(HTTP 409\)\nid-1\tGitHub/);
  const human = await run(['set', 'GitHub', '--password-env', 'P'], { ...env, P: 'x' });
  assert.equal(human.status, 1);
  assert.match(human.stderr, /was not created by casa-vault/);
});

test('casa-vault set: only the options given are sent; empty clears; the answer lists what changed', async () => {
  const { casa, relay } = await setup();
  const env = relay.envFor('wrk00000aaaa');
  const r = await run(['set', 'new-1', '--username', 'qa2', '--notes', '', '--generate'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(casa.seen.at(-1).json, { sid: 'wrk00000aaaa', ref: 'new-1', username: 'qa2', notes: '', generate: true });
  assert.match(r.stdout, /^id: new-1\nname: Thing\nchanged: username, password, notes\npassword: generated/);
});

test('relay: add/set are POST only, size-limited; lookups stay GET only', async () => {
  const { relay } = await setup();
  const e = relay.envFor('wrk00000aaaa');
  const go = (path, method, body) => fetch(`${e.CASA_VAULT_URL}${path}`, { method, headers: { authorization: `Bearer ${e.CASA_VAULT_TOKEN}`, 'content-type': 'application/x-www-form-urlencoded' }, body });
  assert.equal((await go('/add', 'GET')).status, 405);
  assert.equal((await go('/get?ref=x', 'POST', 'x=1')).status, 405);
  assert.equal((await go('/add', 'POST', `name=X&notes=${'a'.repeat(70 * 1024)}`)).status, 413);
  assert.equal((await go('/add', 'POST', 'name=X&generate=lots')).status, 400);
  const ok = await go('/add', 'POST', 'name=X&generate=');
  assert.equal(ok.status, 200);
});

test('vault_add (managers): generated password only; the text names the item', async () => {
  const { casa } = await setup();
  const o = { base: casa.base, auth: AUTH, sid: 'mgr00000aaaa' };
  const r = await vaultAdd({ ...o, args: { name: 'Svc login', username: 'svc', password: 'ignored', length: 30 } });
  assert.deepEqual(casa.seen.at(-1).json, { sid: 'mgr00000aaaa', name: 'Svc login', generate: 30, username: 'svc' });
  assert.match(r.text, /^Created new-1 "Svc login" in collection "Shared"; password generated/);
  await assert.rejects(vaultAdd({ ...o, args: { name: 'GitHub' } }), /already exists/);
  await assert.rejects(vaultAdd({ ...o, args: {} }), /name is required/);
});

test('casa-vault: search, item description, status', async () => {
  const { relay } = await setup();
  const env = relay.envFor('wrk00000aaaa');
  const s = await run(['search', 'git', 'hub'], env);
  assert.equal(s.status, 0);
  assert.equal(s.stdout, 'id-1\tGitHub\tlogin\tdevon\tDev\n');
  const d = await run(['get', 'GitHub'], env);
  assert.equal(d.status, 0);
  assert.match(d.stdout, /^id: id-1\nname: GitHub\ntype: login\nusername: devon\nfolder: Dev\nuri: https:\/\/github.com\nfields: username, password, api token\n$/);
  const st = await run(['status'], env);
  assert.match(st.stdout, /configured: yes\nunlocked: yes, 3 items/);
});

test('casa-vault: failures exit 1 with the reason on stderr and nothing on stdout', async () => {
  const { casa, relay } = await setup();
  const env = relay.envFor('wrk00000aaaa');
  const nf = await run(['get', 'Nope', '--field', 'password'], env);
  assert.equal(nf.status, 1);
  assert.equal(nf.stdout, '');
  assert.match(nf.stderr, /^casa-vault: no item named or with id "Nope" \(HTTP 404\)/);
  const amb = await run(['get', 'Dup', '--field', 'password'], env);
  assert.equal(amb.status, 1);
  assert.match(amb.stderr, /2 items are named "Dup"; use the id \(HTTP 409\)\nd1\tDup\tlogin\ta\t\nd2\tDup/);
  const nofield = await run(['get', 'GitHub', '--field', 'pin'], env);
  assert.match(nofield.stderr, /has no field "pin"; it has: username, password, api token/);
  const none = await run(['search', 'none'], env);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no vault item matches "none"/);
  casa.state.down = true;
  const down = await run(['search', 'git'], env);
  assert.equal(down.status, 1);
  assert.equal(down.stdout, '');
  assert.match(down.stderr, /unreachable during sync: ECONNREFUSED \(HTTP 502\)/);
  const bad = await run(['search', 'git'], { ...env, CASA_VAULT_TOKEN: 'f'.repeat(48) });
  assert.match(bad.stderr, /token is not valid/);
  const gone = await run(['search', 'git'], { ...env, CASA_VAULT_URL: 'http://127.0.0.1:9' });
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /relay did not answer/);
});

test('casa-vault: usage errors exit 2; outside a team session exit 3 with the reason', async () => {
  const env = { CASA_VAULT_URL: 'http://127.0.0.1:9', CASA_VAULT_TOKEN: 'f'.repeat(48) };
  assert.equal((await run(['frob'], env)).status, 2);
  assert.equal((await run(['get'], env)).status, 2);
  assert.equal((await run(['search'], env)).status, 2);
  assert.equal((await run(['get', 'a', 'b'], env)).status, 2);
  assert.equal((await run(['--help'], env)).status, 0);
  const outside = await run(['search', 'x'], {});
  assert.equal(outside.status, 3);
  assert.match(outside.stderr, /only inside a casa team session/);
});

test('sessionVaultEnv: the casa-vault directory first on PATH (":" on POSIX, ";" and Path on Windows); nothing without a relay', () => {
  const extra = { CASA_VAULT_URL: 'http://127.0.0.1:5', CASA_VAULT_TOKEN: 't' };
  const lin = sessionVaultEnv({ PATH: '/usr/bin:/bin', HOME: '/h' }, extra, { platform: 'linux', binDir: '/etc/casa-runner/bin' });
  assert.equal(lin.PATH, '/etc/casa-runner/bin:/usr/bin:/bin');
  assert.equal(lin.CASA_VAULT_TOKEN, 't');
  const win = sessionVaultEnv({ Path: 'C:\\Windows', HOME: 'C:\\U' }, extra, { platform: 'win32', binDir: 'C:\\Users\\D\\.config\\casa-runner\\bin' });
  assert.equal(win.Path, 'C:\\Users\\D\\.config\\casa-runner\\bin;C:\\Windows');
  assert.equal(win.PATH, undefined);
  const none = { PATH: '/bin' };
  assert.equal(sessionVaultEnv(none, {}), none);
  assert.equal(sessionVaultEnv({ PATH: '/bin' }, extra).PATH, '/bin', 'no bin dir (install failed): PATH untouched');
});

test('installCli: copies only casa-vault, executable, with LF line endings (a CRLF Windows checkout still runs)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'casa-vault-bin-'));
  const src = join(d, 'src-casa-vault');
  writeFileSync(src, readFileSync(SCRIPT_SRC, 'utf8').replace(/\n/g, '\r\n'));
  const bin = await installCli(join(d, 'bin'), { src });
  assert.deepEqual(readdirSync(bin), ['casa-vault']);
  const text = readFileSync(join(bin, 'casa-vault'), 'utf8');
  assert.ok(!text.includes('\r'));
  assert.equal(text, readFileSync(SCRIPT_SRC, 'utf8'));
  assert.equal(statSync(join(bin, 'casa-vault')).mode & 0o111, 0o111);
  const r = await new Promise((resolve) => { const p = spawn(join(bin, 'casa-vault'), ['search', 'x'], { env: { PATH: process.env.PATH } }); let e = ''; p.stderr.on('data', (c) => { e += c; }); p.on('close', (status) => resolve({ status, e })); });
  assert.equal(r.status, 3);
  assert.match(r.e, /only inside a casa team session/);
});

test('installCli: a script in use (Windows refuses to replace it) is moved aside; a failure leaves the old one in place', async () => {
  const d = mkdtempSync(join(tmpdir(), 'casa-lock-bin-'));
  const bin = join(d, 'bin'); const src = join(d, 'src'); const dest = join(bin, 'casa-lock');
  const put = (text, move) => { writeFileSync(src, text); return installCli(bin, { src, name: 'casa-lock', move }); };
  await put('one\n');
  const eperm = () => Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  // As Windows does: renaming ONTO an existing file that is running is refused, renaming it away is not.
  const inUse = async (from, to) => { if (existsSync(to)) throw eperm(); return rename(from, to); };
  await put('two\n', inUse);
  assert.equal(readFileSync(dest, 'utf8'), 'two\n');
  assert.equal(statSync(dest).mode & 0o111, 0o111);
  assert.deepEqual(readdirSync(bin), ['casa-lock']);
  // The new file cannot be put in place at all: the old one comes back, nothing is left over, the error is told.
  await assert.rejects(put('three\n', async (from, to) => { if (from.endsWith('.tmp')) throw eperm(); return rename(from, to); }), /EPERM/);
  assert.equal(readFileSync(dest, 'utf8'), 'two\n');
  assert.deepEqual(readdirSync(bin), ['casa-lock']);
  // A set-aside copy that could not be deleted then goes at the next install; another script's does not.
  writeFileSync(`${dest}.1-a.old`, 'x'); writeFileSync(join(bin, 'casa-vault.1-a.old'), 'x');
  await put('four\n');
  assert.deepEqual(readdirSync(bin).sort(), ['casa-lock', 'casa-vault.1-a.old']);
});

test('vault_search (managers): names and ids as text; an empty result says so; a failure throws the reason', async () => {
  const { casa } = await setup();
  const o = { base: casa.base, auth: AUTH, sid: 'mgr00000aaaa' };
  const r = await vaultSearch({ ...o, args: { query: 'git' } });
  assert.equal(r.text, 'id\tname\ttype\tusername\tfolder\nid-1\tGitHub\tlogin\tdevon\tDev\n');
  assert.deepEqual(casa.seen.at(-1).json, { sid: 'mgr00000aaaa', q: 'git' });
  assert.match((await vaultSearch({ ...o, args: { query: 'none' } })).text, /No vault item matches "none"/);
  await assert.rejects(vaultSearch({ ...o, args: { query: '' } }), /query is required/);
  casa.state.down = true;
  await assert.rejects(vaultSearch({ ...o, args: { query: 'git' } }), /unreachable during sync.*\(HTTP 502\)/);
  await assert.rejects(vaultSearch({ base: 'http://127.0.0.1:9', auth: AUTH, sid: 's', args: { query: 'git' } }), /could not reach casa/);
});

test('team: vault_search for managers only; prompt lines name the tool (managers) and the CLI (workers), with the never-print rule', async () => {
  const calls = [];
  const team = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab',
    vaultSearch: async (n, a) => { calls.push([n.sid, a.query]); if (a.query === 'x') throw new Error('the vault is not configured'); return { text: 'id\tname' }; } });
  const mgr = { sid: 'mgr00000', role: 'manager', project: 'Casa', cwd: '/p', depth: 0, parent: null, usage: {}, models: {} };
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(mgr.sid, mgr); team.nodes.set(wkr.sid, wkr);
  const m = team.extrasFor(mgr.sid);
  assert.ok(m.allowedTools.includes('mcp__casa__vault_search'));
  assert.match(m.systemAppend, /mcp__casa__vault_search/);
  assert.match(m.systemAppend, /Never put a secret in chat/);
  const tool = m.tools.find((t) => t.name === 'vault_search');
  assert.equal((await tool.handler({ query: 'git' })).content[0].text, 'id\tname');
  const bad = await tool.handler({ query: 'x' });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /^Vault search failed: the vault is not configured/);
  const w = team.extrasFor(wkr.sid);
  assert.ok(!w.allowedTools.includes('mcp__casa__vault_search'), 'workers use the CLI');
  assert.ok(!w.allowedTools.includes('mcp__casa__vault_add'));
  assert.match(w.systemAppend, /casa-vault add --name X/);
  assert.match(w.systemAppend, /never put one on a command line/);
  assert.match(w.systemAppend, /casa-vault get <name-or-id>/);
  assert.match(w.systemAppend, /Never print a secret in chat or a report/);
  const adder = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab',
    vaultSearch: async () => ({ text: '' }), vaultAdd: async (n, a) => ({ text: `Created x "${a.name}"` }) });
  adder.nodes.set(mgr.sid, mgr); adder.nodes.set(wkr.sid, wkr);
  const am = adder.extrasFor(mgr.sid);
  assert.ok(am.allowedTools.includes('mcp__casa__vault_add'));
  assert.match(am.systemAppend, /mcp__casa__vault_add/);
  assert.equal((await am.tools.find((t) => t.name === 'vault_add').handler({ name: 'N' })).content[0].text, 'Created x "N"');
  assert.ok(!adder.extrasFor(wkr.sid).allowedTools.includes('mcp__casa__vault_add'), 'workers use casa-vault add');
  const plain = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab' });
  plain.nodes.set(mgr.sid, mgr);
  assert.doesNotMatch(plain.extrasFor(mgr.sid).systemAppend, /vault/);
});

test('runner: a team session\'s env gets the relay and casa-vault on PATH; any other session does not; the token never carries the bearer', () => {
  const root = mkdtempSync(join(tmpdir(), 'casa-vault-runner-'));
  const config = parseConfig(JSON.stringify({
    runner: 'workpc', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner', secretFile: '/dev/null', configDir: join(root, 'cfg'),
    accounts: [{ name: 'work', tokenFile: '/nope/work' }], projects: [{ name: 'proj', path: root }],
  }));
  const relay = { envFor: (sid) => ({ CASA_VAULT_URL: 'http://127.0.0.1:7', CASA_VAULT_TOKEN: `tok-${sid}` }), revoke: () => {} };
  const link = { send() {}, sendDurable() {}, on() {} };
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {}, vaultRelay: relay });
  r.team.nodes.set('wkr00000', { sid: 'wkr00000', role: 'worker', project: 'proj', cwd: root, parent: 'mgr00000', depth: 1, usage: {} });
  r.vaultBin = '/cfg/bin';
  const env = r.makeEnv('work', 0, 'wkr00000');
  assert.equal(env.CASA_VAULT_TOKEN, 'tok-wkr00000');
  assert.equal(env.PATH, '/cfg/bin:/bin');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN, 'the safety env is still built first');
  const phone = r.makeEnv('work', 0, 'phone000');
  assert.equal(phone.CASA_VAULT_TOKEN, undefined, 'not a team session');
  assert.equal(phone.PATH, '/bin');
  assert.equal(r.makeEnv('work').CASA_VAULT_URL, undefined);
});

test('runner: startVault starts the relay and installs casa-vault beside the config', async () => {
  const root = mkdtempSync(join(tmpdir(), 'casa-vault-start-'));
  const config = parseConfig(JSON.stringify({
    runner: 'workpc', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner', secretFile: '/dev/null', configDir: join(root, 'cfg'),
    accounts: [{ name: 'work', tokenFile: '/nope/work' }], projects: [{ name: 'proj', path: root }],
  }));
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link: { send() {}, sendDurable() {}, on() {} }, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {},
    configPath: join(root, 'config.jsonc'), casaHttp: { base: 'http://127.0.0.1:9', auth: AUTH } });
  await r.startVault();
  closers.push(() => r.vault.stop());
  assert.equal(r.vaultBin, join(root, 'bin'));
  assert.deepEqual(readdirSync(r.vaultBin).sort(), ['casa-lock', 'casa-vault']);
  r.team.nodes.set('wkr00000', { sid: 'wkr00000', role: 'worker', project: 'proj', cwd: root, parent: 'mgr00000', depth: 1, usage: {} });
  const env = r.makeEnv('work', 0, 'wkr00000');
  assert.match(env.CASA_VAULT_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(env.PATH, `${join(root, 'bin')}:/bin`);
  // The next process of this runner: a shell that outlived the restart has a working address and token.
  r.vault.stop();
  const r2 = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link: { send() {}, sendDurable() {}, on() {} }, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {},
    configPath: join(root, 'config.jsonc'), casaHttp: { base: 'http://127.0.0.1:9', auth: AUTH } });
  await r2.startVault();
  closers.push(() => r2.vault.stop());
  const status = async () => (await fetch(`${env.CASA_VAULT_URL}/status`, { headers: { authorization: `Bearer ${env.CASA_VAULT_TOKEN}` } })).status;
  assert.equal(await status(), 401, 'a session this runner does not have');
  const node = { sid: 'wkr00000', role: 'worker', project: 'proj', cwd: root, parent: 'mgr00000', depth: 1, usage: {} };
  r2.team.nodes.set('wkr00000', node);
  for (const state of ['working', 'waiting', 'lost']) { node.state = state; assert.equal(await status(), 502, `${state}: accepted (casa is not there)`); }
  for (const state of ['done', 'failed', 'stopped', 'merged', 'rotated']) { node.state = state; assert.equal(await status(), 401, state); }
  r2.sessions.set('wkr00000', {});
  assert.equal(await status(), 502, 'its session is open');
  r2.sessions.clear(); node.state = 'working'; node.retired = { at: 1 };
  assert.equal(await status(), 401, 'archived');
});
