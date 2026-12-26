// Machine locks on a runner: the tool, the relay and scripts/casa-lock, against a fake casa.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { machineLock, statusText } from '../src/machine-lock.mjs';
import { VaultRelay } from '../src/vault.mjs';
import { Team } from '../src/team.mjs';
import { fakeSdk, fakeZ } from './fake-sdk.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/casa-lock', import.meta.url));
const AUTH = 'Bearer casarun1.homepc.' + 'x'.repeat(40);
const closers = [];
after(() => { for (const c of closers) c(); });

const hold = (o = {}) => ({ sid: 'wrk00000aaaa', project: 'Game', title: 'UI', machine: 'homepc', locks: ['screen'], reason: 'r', since: Date.now(), expires: Date.now() + 900_000, warning: null, ...o });
const held = (already = false, o) => [200, { state: 'held', already, hold: hold(o) }];
const waiting = (position = 1) => [200, { state: 'waiting', machine: 'homepc', name: 'Home PC', locks: ['screen'], position, blocked_by: 'screen held by Stavro (abcd1234) for "render"' }];
const released = [200, { machine: 'homepc', name: 'Home PC', released: ['screen'], left_line: false }];
const lost = [409, { error: 'not_held', reason: 'you hold no lock on Home PC: your screen was freed by devon 1 min ago' }];
const down = [503, { error: 'locks_unavailable', reason: 'casa cannot read its lock file' }];

/** A fake casa answering each action from a script of answers (the last one repeats). */
async function fakeCasa(plan) {
  const seen = [];
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const action = req.url.split('/').pop();
      seen.push({ action, path: req.url, auth: req.headers.authorization, json: JSON.parse(Buffer.concat(chunks).toString()) });
      const list = plan[action] ?? [[500, { error: 'unplanned' }]];
      const a = list.length > 1 ? list.shift() : list[0];
      if (a === 'hang') return;
      res.writeHead(a[0], { 'content-type': 'application/json' }); res.end(JSON.stringify(a[1]));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => { srv.close(); srv.closeAllConnections(); });
  return { seen, base: `http://127.0.0.1:${srv.address().port}`, count: (a) => seen.filter((s) => s.action === a).length };
}
async function setup(plan) {
  const casa = await fakeCasa(plan);
  const relay = new VaultRelay({ casa: () => ({ base: casa.base, auth: AUTH }) });
  await relay.start();
  closers.push(() => relay.stop());
  return { casa, relay, env: relay.envFor('wrk00000aaaa') };
}
function start(args, env) {
  const cwd = mkdtempSync(join(tmpdir(), 'casa-lock-cli-'));
  const p = spawn('bash', [SCRIPT, ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, ...env } });
  let stdout = ''; let stderr = '';
  p.stdout.on('data', (c) => { stdout += c; }); p.stderr.on('data', (c) => { stderr += c; });
  const done = new Promise((r) => p.on('close', (status) => r({ status, stdout, stderr, cwd })));
  return { p, cwd, done, err: () => stderr };
}
const run = (args, env) => start(args, env).done;
const until = async (f, ms = 8000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };
const RUN = ['run', '--machine', 'homepc', '--lock', 'screen', '--reason', 'UI test', '--'];

// ----------------------------------------------------------------- tool ---
const tool = (plan, args, extra = {}) => {
  const seen = [];
  const call = async (base, auth, method, path, { json }) => {
    const action = path.split('/').pop(); seen.push({ action, json });
    const list = plan[action]; const a = list.length > 1 ? list.shift() : list[0];
    if (a instanceof Error) throw a;
    return { status: a[0], body: a[1] };
  };
  return { seen, r: machineLock({ base: 'http://c', auth: AUTH, sid: 's1', args, call, sleep: async () => {}, ...extra }) };
};

test('tool: acquire waits in line, asking again with the rest of its wait', async () => {
  let t = 0;
  const { seen, r } = tool({ acquire: [waiting(2), waiting(1), held()] }, { action: 'acquire', machine: 'homepc', locks: ['screen'], reason: 'x', wait_s: 60, ttl_s: 600 }, { now: () => (t += 5000) });
  assert.match((await r).text, /^You hold: screen on homepc until \d\d:\d\d UTC \(15 min\)/);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].json, { sid: 's1', machine: 'homepc', locks: ['screen'], reason: 'x', wait_s: 55, ttl_s: 600 });
  assert.ok(seen[2].json.wait_s < seen[1].json.wait_s);
});

test('tool: an outage while in line is waited out; a refusal, a first-call outage and a strange answer are errors', async () => {
  const a = { action: 'acquire', locks: ['screen'], reason: 'x', wait_s: 60 };
  const ok = tool({ acquire: [waiting(), new Error('ECONNREFUSED'), held(true)] }, a);
  assert.match((await ok.r).text, /^You hold/, 'already = the answer that was lost, not an older hold');
  await assert.rejects(tool({ acquire: [new Error('ECONNREFUSED')] }, a).r, /could not reach casa: ECONNREFUSED/);
  await assert.rejects(tool({ acquire: [[409, { error: 'busy', reason: 'screen held by Stavro' }]] }, a).r, /held by Stavro \(HTTP 409\)/);
  await assert.rejects(tool({ acquire: [[200, 'hello']] }, a).r, /does not understand/);
  await assert.rejects(tool({ acquire: [[404, { error: 'not_found' }]] }, a).r, /does not offer machine locks yet/);
  await assert.rejects(tool({}, { ...a, wait_s: 9999 }).r, /wait_s must be 0 to 1200/);
  await assert.rejects(tool({}, { action: 'steal' }).r, /action must be one of/);
  let t = 0;
  await assert.rejects(tool({ acquire: [waiting(), down] }, { ...a, wait_s: 1200 }, { now: () => (t += 10_000) }).r, /cannot read its lock file.*still be in line for up to 3 min/);
});

test('tool: a cancelled acquire gives back what it got, but not an older hold', async () => {
  const run1 = async (answer) => {
    const ac = new AbortController();
    const seen = [];
    const call = async (b, au, m, path) => { const action = path.split('/').pop(); seen.push(action); if (action === 'acquire') ac.abort(); const a = action === 'acquire' ? answer : released; return { status: a[0], body: a[1] }; };
    await assert.rejects(machineLock({ base: 'http://c', auth: AUTH, sid: 's', args: { action: 'acquire', locks: ['gpu'], reason: 'x' }, signal: ac.signal, call }), /cancelled/);
    return seen;
  };
  assert.deepEqual(await run1(held()), ['acquire', 'release']);
  assert.deepEqual(await run1(held(true)), ['acquire']);
});

test('tool: older hold, renew, release, status', async () => {
  assert.match((await tool({ acquire: [held(true)] }, { action: 'acquire', locks: ['screen'], reason: 'x' }).r).text, /^You already held this; time limit extended/);
  const rn = tool({ renew: [[200, { hold: hold({ warning: 'the harness could not be asked' }) }]] }, { action: 'renew', machine: 'homepc', ttl_s: 1200 });
  assert.match((await rn.r).text, /^Renewed: screen on homepc[^\n]*\nWarning: the harness could not be asked/);
  assert.deepEqual(rn.seen[0].json, { sid: 's1', machine: 'homepc', ttl_s: 1200 });
  await assert.rejects(tool({ renew: [lost] }, { action: 'renew' }).r, /freed by devon/);
  assert.equal((await tool({ release: [released] }, { action: 'release' }).r).text, 'released screen on Home PC');
  assert.equal(statusText({ problem: null, machines: [] }), 'No lock is held and nobody waits.');
  assert.equal(statusText({ problem: 'cannot read', machines: [] }), 'PROBLEM: cannot read', 'a fault is never "nobody holds one"');
  const s = statusText({ problem: null, machines: [{ machine: 'homepc', name: 'Home PC', holds: [hold()], waiting: [{ ...hold({ project: 'Stavro', title: null, locks: ['quiet'], reason: 'audio' }), position: 1, blocked_by: 'screen held by Game' }] }] });
  assert.match(s, /^Home PC \(homepc\)\n  held: screen by Game · UI \(wrk00000\), "r"/);
  assert.match(s, /waiting 1: quiet for Stavro \(wrk00000\), "audio": screen held by Game/);
  await assert.rejects(tool({ status: [[200, {}]] }, { action: 'status' }).r, /does not understand/);
});

test('team: managers and workers have machine_lock and are told when to use it', async () => {
  const mk = (o) => { const t = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab', ...o });
    t.nodes.set('mgr00000', { sid: 'mgr00000', role: 'manager', project: 'Casa', cwd: '/p', depth: 0, parent: null, usage: {}, models: {} });
    t.nodes.set('wkr00000', { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} }); return t; };
  const team = mk({ machineLock: async (n, a) => { if (a.action === 'renew') throw new Error('you hold no lock'); return { text: `${n.sid} ${a.action}` }; } });
  for (const sid of ['mgr00000', 'wkr00000']) {
    const x = team.extrasFor(sid);
    assert.ok(x.allowedTools.includes('mcp__casa__machine_lock'));
    assert.match(x.systemAppend, /casa-lock run --machine homepc/);
    const t = x.tools.find((y) => y.name === 'machine_lock');
    assert.equal((await t.handler({ action: 'status' })).content[0].text, `${sid} status`);
    const bad = await t.handler({ action: 'renew' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /^Machine lock: you hold no lock/);
  }
  assert.doesNotMatch(mk({}).extrasFor('wkr00000').systemAppend, /casa-lock/);
});

// ------------------------------------------------------ relay and script ---
test('relay: POST only, the session token, casa gets the bearer and the sid', async () => {
  const { casa, env } = await setup({ status: [[200, { problem: null, machines: [] }]] });
  const go = (method, tok) => fetch(`${env.CASA_VAULT_URL}/lock/status`, { method, headers: { authorization: `Bearer ${tok}` }, ...(method === 'POST' ? { body: 'machine=homepc' } : {}) });
  assert.equal((await go('GET', env.CASA_VAULT_TOKEN)).status, 405);
  assert.equal((await go('POST', 'f'.repeat(48))).status, 401);
  assert.equal(casa.seen.length, 0);
  assert.equal((await go('POST', env.CASA_VAULT_TOKEN)).status, 200);
  assert.deepEqual(casa.seen, [{ action: 'status', path: '/api/v1/locks/agent/status', auth: AUTH, json: { sid: 'wrk00000aaaa', machine: 'homepc' } }]);
});

test('casa-lock run: waits, runs the command with its stdin and exit code, gives the lock back', async () => {
  const { casa, env } = await setup({ acquire: [waiting(), held()], release: [released] });
  const { p, done } = start([...RUN, 'bash', '-c', 'cat; echo "got $1"; exit 7', 'x', 'a b'], env);
  p.stdin.end('input\n');
  const r = await done;
  assert.equal(r.status, 7);
  assert.equal(r.stdout, 'input\ngot a b\n', 'only the command writes to stdout');
  assert.match(r.stderr, /waiting for screen on Home PC, place 1 in line: screen held by Stavro/);
  assert.match(r.stderr, /holding screen on homepc.*\ncasa-lock: released screen on Home PC\n$/);
  assert.deepEqual(casa.seen.map((s) => s.action), ['acquire', 'acquire', 'release']);
  const { wait_s, ...rest } = casa.seen[0].json;
  assert.deepEqual(rest, { sid: 'wrk00000aaaa', machine: 'homepc', locks: 'screen', reason: 'UI test', ttl_s: '600' });
  assert.equal(wait_s, '1800');
  assert.deepEqual(readdirSync(r.cwd), [], 'no temporary files left');
});

test('casa-lock run: inside a lock held before, it does not give that one back', async () => {
  const { casa, env } = await setup({ acquire: [held(true)], release: [released] });
  assert.equal((await run([...RUN, 'true'], env)).status, 0);
  assert.equal(casa.count('release'), 0);
});

test('casa-lock run: not given = the command is not started, exit 1 with the reason', async () => {
  for (const a of [[409, { error: 'busy', reason: 'screen on Home PC is not free after waiting' }], down]) {
    const { casa, env } = await setup({ acquire: [a], release: [released] });
    const r = await run([...RUN, 'touch', 'started'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`^casa-lock: ${a[1].reason}`));
    assert.ok(!existsSync(join(r.cwd, 'started')));
    assert.equal(casa.count('release'), 0);
  }
});

test('casa-lock run: renews; a failed renewal is tried again; a lost lock stops the command and its children, exit 4', async () => {
  const { casa, env } = await setup({ acquire: [held()], renew: [[200, { hold: hold() }], down, lost], release: [released] });
  const t0 = Date.now();
  const r = await run([...RUN, 'bash', '-c', 'sleep 60 & echo $! > child; wait'], { ...env, CASA_LOCK_RENEW_S: '0.2' });
  assert.equal(r.status, 4, r.stderr);
  assert.ok(Date.now() - t0 < 20_000);
  assert.match(r.stderr, /LOST THE LOCK, the command was stopped: .*freed by devon/);
  assert.equal(casa.count('renew'), 3);
  assert.equal(casa.count('release'), 0, 'it is not ours any more');
  const pid = Number(readFileSync(join(r.cwd, 'child'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), 'the grandchild is stopped too');
});

test('casa-lock: stopped while running or while in line, it stops the command and gives the lock back at once', async () => {
  const a = await setup({ acquire: [held()], release: [released] });
  const x = start([...RUN, 'bash', '-c', 'echo $$ > child; sleep 60'], a.env);
  await until(() => existsSync(join(x.cwd, 'child')) && readFileSync(join(x.cwd, 'child'), 'utf8').trim());
  x.p.kill('SIGTERM');
  assert.equal((await x.done).status, 143);
  assert.equal(a.casa.count('release'), 1);
  assert.throws(() => process.kill(Number(readFileSync(join(x.cwd, 'child'), 'utf8')), 0));

  const b = await setup({ acquire: [waiting(), 'hang'], release: [released] });
  const y = start(['acquire', '--lock', 'screen', '--reason', 'r', '--wait', '10m'], b.env);
  await until(() => b.casa.count('acquire') === 2);
  y.p.kill('SIGTERM');
  assert.equal((await y.done).status, 143);
  assert.equal(b.casa.count('release'), 1, 'out of the line');
});

test('casa-lock acquire, renew, release, status', async () => {
  const { casa, env } = await setup({ acquire: [held()], renew: [[200, { hold: hold() }], lost], release: [released], status: [[200, { problem: null, machines: [] }]] });
  const a = await run(['acquire', '--lock=screen', '--lock', 'gpu', '--reason', 'r', '--wait', '20m', '--ttl', '1h'], env);
  assert.equal(a.status, 0);
  assert.match(a.stderr, /holding screen on homepc/);
  assert.equal(casa.count('release'), 0, 'acquire keeps it');
  assert.deepEqual(casa.seen[0].json, { sid: 'wrk00000aaaa', locks: 'screen,gpu', reason: 'r', wait_s: '1200', ttl_s: '3600' });
  assert.match((await run(['renew', '--ttl', '90'], env)).stdout, /^screen on homepc until/);
  const l = await run(['renew'], env);
  assert.equal(l.status, 1); assert.equal(l.stdout, ''); assert.match(l.stderr, /freed by devon/);
  assert.equal((await run(['release', '--machine', 'homepc'], env)).stdout, 'released screen on Home PC\n');
  assert.equal((await run(['status'], env)).stdout, 'No lock is held and nobody waits.\n');
});

// ------------------------------------------------------ runner restarts ---
/** A runner's relay that can be restarted: the old process's connections break, the new one has only its port file and credential. */
async function restartable(plan) {
  const casa = await fakeCasa(plan);
  const portFile = join(mkdtempSync(join(tmpdir(), 'casa-relay-')), 'relay-port');
  const logs = [];
  const x = { casa, logs, portFile, relay: null,
    async up() { x.relay = new VaultRelay({ casa: () => ({ base: casa.base, auth: AUTH }), portFile, log: (m) => logs.push(m) }); await x.relay.start(); },
    down() { const s = x.relay.server; x.relay.stop(); s?.closeAllConnections(); } };
  await x.up();
  closers.push(() => x.down());
  return { ...x, x, env: { ...x.relay.envFor('wrk00000aaaa'), CASA_LOCK_RETRY_S: '0.1' } };
}

test('runner restart: the relay has the same address and tokens; a taken port is said and replaced', async () => {
  const { x, env, portFile, logs } = await restartable({});
  const e = () => x.relay.envFor('wrk00000aaaa');
  x.down(); await x.up();
  assert.deepEqual([e().CASA_VAULT_URL, e().CASA_VAULT_TOKEN], [env.CASA_VAULT_URL, env.CASA_VAULT_TOKEN]);
  assert.ok(!logs.some((m) => /WARNING/.test(m)));
  x.down();
  const thief = createServer(() => {}); await new Promise((r) => thief.listen(Number(new URL(env.CASA_VAULT_URL).port), '127.0.0.1', r));
  closers.push(() => thief.close());
  await x.up();
  assert.notEqual(e().CASA_VAULT_URL, env.CASA_VAULT_URL);
  assert.ok(logs.some((m) => /WARNING.*port \d+ is taken \(EADDRINUSE\)/.test(m)));
  assert.equal(readFileSync(portFile, 'utf8'), `${new URL(e().CASA_VAULT_URL).port}\n`);
  x.down(); writeFileSync(portFile, 'junk'); await x.up();
  assert.match(e().CASA_VAULT_URL, /:\d+$/);
});

test('runner restart: a waiting run keeps asking and gets its lock, also when it began while the runner was down', async () => {
  const a = await restartable({ acquire: [waiting(), 'hang', held()], release: [released] });
  const r = start([...RUN, 'echo', 'ran'], a.env);
  await until(() => a.casa.count('acquire') === 2);
  a.x.down();
  await until(() => /asking again until the wait is over/.test(r.err()));
  assert.equal(a.casa.count('release'), 0, 'it did not leave the line');
  await a.x.up();
  const d = await r.done;
  assert.equal(d.status, 0, d.stderr); assert.equal(d.stdout, 'ran\n');
  assert.equal(d.stderr.match(/asking again/g).length, 1, 'said once');
  assert.deepEqual(a.casa.seen.map((s) => s.action), ['acquire', 'acquire', 'acquire', 'release']);

  const b = await restartable({ acquire: [held()], release: [released] });
  b.x.down();
  const s = start([...RUN, 'true'], b.env);
  await until(() => /asking again/.test(s.err()));
  await b.x.up();
  assert.equal((await s.done).status, 0);
  b.x.down();
  const none = await run([...RUN.slice(0, 1), '--wait', '1', ...RUN.slice(1), 'touch', 'started'], b.env);
  assert.equal(none.status, 1, 'never back within its wait: not started');
  assert.match(none.stderr, /relay did not answer/);
  assert.ok(!existsSync(join(none.cwd, 'started')));
});

test('runner restart: a running command is not stopped, its lock is renewed after it and given back even when the runner is down at the end', async () => {
  const { casa, x, env } = await restartable({ acquire: [held()], renew: [[200, { hold: hold() }]], release: [released] });
  const r = start([...RUN, 'bash', '-c', 'until [ -e stop ]; do sleep 0.05; done; echo finished'], { ...env, CASA_LOCK_RENEW_S: '0.1' });
  await until(() => casa.count('renew') >= 1);
  x.down();
  await new Promise((d) => setTimeout(d, 500));
  const n = casa.count('renew');
  await x.up();
  await until(() => casa.count('renew') > n);
  x.down();
  writeFileSync(join(r.cwd, 'stop'), '');
  await until(() => /asking again for up to 5 minutes/.test(r.err()));
  await x.up();
  const d = await r.done;
  assert.equal(d.status, 0, d.stderr); assert.equal(d.stdout, 'finished\n');
  assert.equal(casa.count('release'), 1);
});

test('runner restart: a detached hold\'s renew and release wait for the runner; one that stays away is an error', async () => {
  const { casa, x, env } = await restartable({ renew: [[200, { hold: hold() }]], release: [released] });
  for (const [cmd, out] of [['renew', /^screen on homepc until/], ['release', /^released screen/]]) {
    x.down();
    const r = start([cmd, '--machine', 'homepc'], env);
    await until(() => /asking again/.test(r.err()));
    await x.up();
    const d = await r.done;
    assert.equal(d.status, 0, d.stderr); assert.match(d.stdout, out);
  }
  assert.equal(casa.seen.length, 2);
  x.down();
  const d = await run(['renew'], { ...env, CASA_LOCK_AWAY_S: '1' });
  assert.equal(d.status, 1); assert.equal(d.stdout, ''); assert.match(d.stderr, /relay did not answer[^]*relay did not answer/);
});

test('casa-lock: usage errors ask nothing of casa; outside a team session it says so', async () => {
  const { casa, env } = await setup({});
  for (const [args, re] of [
    [['run', '--lock', 'screen', '--reason', 'r'], /run what\?/], [['run', '--reason', 'r', '--', 'true'], /which lock\?/],
    [['acquire', '--lock', 'gpu'], /--reason is required/], [['acquire', '--lock', 'gpu', '--reason', 'r', '--wait', 'soon'], /--wait takes seconds/],
    [['grab'], /unknown command: grab/], [['run', 'true'], /goes after --/], [['release', '--', 'x'], /only run takes a command/],
  ]) {
    const r = await run(args, env);
    assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re);
  }
  assert.equal(casa.seen.length, 0);
  const no = await run(['status'], {});
  assert.equal(no.status, 3); assert.match(no.stderr, /only inside a casa team session/);
  assert.match((await run(['help'], {})).stderr, /casa-lock run --lock/);
});
