/*
 * A session end to end against the scripted SDK: the gates abort BEFORE a
 * prompt leaves, approvals wait and are answered, AskUserQuestion carries its
 * answers back, interrupts release waiting approvals, show_user uploads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerSession, mimeOf } from '../src/session.mjs';
import { buildSdkEnv } from '../src/safety.mjs';
import { LAUNCH_FAILED, TOKEN, askScript, fakeSdk, fakeZ } from './fake-sdk.mjs';
import { rmSync } from 'node:fs';

const PARENT = { PATH: '/usr/bin', HOME: '/home/test' };

function harness({ sdk, mode = 'default', env, extra = {} } = {}) {
  const events = [];
  const deltas = [];
  const files = [];
  const s = new RunnerSession({
    sid: '11111111-1111-4111-8111-111111111111', cwd: mkdtempSync(join(tmpdir(), 'casa-run-')), mode, title: 'say hi',
    sdk, z: fakeZ, account: 'personal', machine: 'TEST',
    makeEnv: env ?? (() => buildSdkEnv({ parent: PARENT, token: TOKEN })),
    emit: (e) => events.push(e), delta: (t) => deltas.push(t),
    upload: (f) => { files.push(f); return `fid-${files.length}`; },
    idleMs: 60_000, log: () => {}, ...extra,
  });
  const until = async (pred, ms = 2000) => {
    const t0 = Date.now();
    while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timed out; events: ${JSON.stringify(events.map((e) => e.k + ':' + (e.status ?? e.code ?? '')))}`); await new Promise((r) => setTimeout(r, 5)); }
  };
  return { s, events, deltas, files, until };
}

const text = (t) => [{ type: 'text', text: t }];

test('a clean session: preflight passes, init is gated, text streams, the turn reports cost', async () => {
  const sdk = fakeSdk();
  const h = harness({ sdk });
  h.s.start(text('say hi'));
  await h.until(() => h.events.some((e) => e.k === 'turn'));
  const kinds = h.events.map((e) => e.k);
  assert.ok(kinds.indexOf('account') < kinds.indexOf('init'), 'preflight before init');
  const init = h.events.find((e) => e.k === 'init');
  assert.equal(init.apiKeySource, 'none');
  assert.equal(init.mode, 'default');
  assert.equal(h.events.find((e) => e.k === 'text').text, 'Hi there');
  assert.deepEqual(h.deltas, ['Hi']);
  const turn = h.events.find((e) => e.k === 'turn');
  assert.equal(turn.cost, undefined, 'no cost field: on a subscription it is not spend');
  assert.deepEqual(turn.usage, { input: 10, output: 3, cache_read: 0, cache_write: 0 });
  assert.equal(h.s.status, 'idle');
  // New sessions carry their own id and a title, so Claude Code makes no
  // model call to invent one.
  const opts = sdk.calls.queries[0].options;
  assert.equal(opts.sessionId, h.s.sid);
  assert.equal(opts.title, 'say hi');
  assert.equal(opts.resume, undefined);
  assert.deepEqual(opts.settingSources, ['user', 'project', 'local']);
  assert.equal(opts.permissionMode, 'default');
  assert.ok(opts.systemPrompt.append.includes('mcp__casa__show_user'));
  h.s.close();
});

test('FORCED FAULT: a planted ANTHROPIC_API_KEY aborts at preflight and NO prompt is ever sent', async () => {
  const sdk = fakeSdk();
  // Planted past buildSdkEnv, the way a future bug would have to plant it.
  const h = harness({ sdk, env: () => ({ ...buildSdkEnv({ parent: PARENT, token: TOKEN }), ANTHROPIC_API_KEY: 'sk-ant-api03-planted' }) });
  h.s.start(text('say hi'));
  await h.until(() => h.s.status === 'fault');
  const fault = h.events.find((e) => e.k === 'fault');
  assert.equal(fault.code, 'api_key_in_use');
  assert.equal(sdk.calls.prompts.length, 0, 'the prompt must never have been released');
  assert.equal(h.events.some((e) => e.k === 'init'), false);
  // A fault is final: nothing flips it back.
  h.s.setStatus('running');
  assert.equal(h.s.status, 'fault');
});

test('FORCED FAULT: init reporting an API key aborts the session even if preflight was fooled', async () => {
  const sdk = fakeSdk({ accountOverride: { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' } });
  const h = harness({ sdk, env: () => ({ ...buildSdkEnv({ parent: PARENT, token: TOKEN }), ANTHROPIC_API_KEY: 'sk-ant-api03-planted' }) });
  h.s.start(text('say hi'));
  await h.until(() => h.s.status === 'fault');
  assert.equal(h.events.find((e) => e.k === 'fault').code, 'api_key_in_use');
  assert.equal(h.events.some((e) => e.k === 'text'), false, 'nothing from the model is relayed after the gate trips');
  assert.ok(sdk.calls.interrupts >= 1, 'the running turn was interrupted');
});

test('FORCED FAULT: a session asked for "default" that comes up in bypass is aborted', async () => {
  const sdk = fakeSdk({ initMode: 'bypassPermissions' });
  const h = harness({ sdk });
  h.s.start(text('hi'));
  await h.until(() => h.s.status === 'fault');
  assert.equal(h.events.find((e) => e.k === 'fault').code, 'permission_mode_mismatch');
});

test('the wrong credential (the box login, not the runner token) is refused at preflight', async () => {
  const sdk = fakeSdk({ accountOverride: { subscriptionType: 'Claude Max', apiProvider: 'firstParty' } });
  const h = harness({ sdk });
  h.s.start(text('hi'));
  await h.until(() => h.s.status === 'fault');
  assert.equal(h.events.find((e) => e.k === 'fault').code, 'wrong_credential');
  assert.equal(sdk.calls.prompts.length, 0);
});

test('an approval waits, shows as waiting, and an allow reaches the tool', async () => {
  const sdk = fakeSdk({ script: askScript() });
  const h = harness({ sdk });
  h.s.start(text('touch a file'));
  await h.until(() => h.events.some((e) => e.k === 'ask'));
  const ask = h.events.find((e) => e.k === 'ask');
  assert.equal(ask.tool, 'Bash');
  assert.equal(ask.input.command, 'touch x');
  assert.equal(ask.canAlways, undefined, 'no "always" offer: the SDK suggests exact-command rules');
  assert.equal(h.s.status, 'waiting');
  assert.equal(h.s.pendingAsks().length, 1);
  // Nothing happens while the phone is away.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.s.status, 'waiting');
  assert.equal(h.s.answer(ask.rid, { behavior: 'allow' }), true);
  await h.until(() => h.events.some((e) => e.k === 'turn'));
  const res = h.events.find((e) => e.k === 'result');
  assert.match(res.text, /^answer:allow:/);
  const answered = h.events.find((e) => e.k === 'answered');
  assert.equal(answered.behavior, 'allow');
  assert.equal(answered.always, undefined);
  assert.equal(h.s.answer(ask.rid, { behavior: 'allow' }), false, 'answering twice is refused');
  h.s.close();
});

test('an allow never adds a permission rule, even if an old phone still sends "always"', async () => {
  let captured;
  const sdk = fakeSdk({ script: async function* (m, options) {
    const r = await options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' }] });
    captured = r;
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  } });
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'ask'));
  h.s.answer(h.events.find((e) => e.k === 'ask').rid, { behavior: 'allow', always: true });
  await h.until(() => captured);
  assert.equal(captured.behavior, 'allow');
  assert.equal(captured.updatedPermissions, undefined, 'the SDK suggestion (an exact-command rule, plus setMode) is not applied');
  h.s.close();
});

test('a deny carries Devon\'s message', async () => {
  const sdk = fakeSdk({ script: askScript() });
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'ask'));
  h.s.answer(h.events.find((e) => e.k === 'ask').rid, { behavior: 'deny', message: 'use the other dir' });
  await h.until(() => h.events.some((e) => e.k === 'result'));
  assert.match(h.events.find((e) => e.k === 'result').text, /use the other dir/);
  h.s.close();
});

test('AskUserQuestion: the answers ride back in updatedInput', async () => {
  const q = { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }] };
  const sdk = fakeSdk({ script: askScript('AskUserQuestion', q) });
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'ask'));
  const ask = h.events.find((e) => e.k === 'ask');
  assert.equal(ask.tool, 'AskUserQuestion');
  h.s.answer(ask.rid, { behavior: 'allow', answers: { 'Which colour?': 'Blue' } });
  await h.until(() => h.events.some((e) => e.k === 'result'));
  assert.match(h.events.find((e) => e.k === 'result').text, /"answers":\{"Which colour\?":"Blue"\}/);
  h.s.close();
});

test('interrupt releases a waiting approval as a deny and stops the turn', async () => {
  const sdk = fakeSdk({ script: askScript() });
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'ask'));
  await h.s.interrupt();
  assert.equal(h.s.pendingAsks().length, 0);
  assert.equal(sdk.calls.interrupts, 1);
  assert.equal(h.events.find((e) => e.k === 'answered').by, 'interrupt');
  h.s.close();
});

test('permission mode and model changes go through the SDK and are recorded', async () => {
  const sdk = fakeSdk();
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'turn'));
  assert.equal(await h.s.setMode('acceptEdits'), 'acceptEdits');
  await h.s.setModel('haiku');
  assert.deepEqual(sdk.calls.modes, ['acceptEdits']);
  assert.deepEqual(sdk.calls.models, ['haiku']);
  await assert.rejects(() => h.s.setMode('yolo'), /unknown permission mode/);
  h.s.close();
});

test('show_user uploads the file and emits a show event; missing and oversized files are refused', async () => {
  const sdk = fakeSdk();
  const h = harness({ sdk });
  writeFileSync(join(h.s.o.cwd, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const ok = await h.s.showUser({ path: 'shot.png', caption: 'the page' });
  assert.match(ok.content[0].text, /Shown to Devon/);
  assert.equal(h.files[0].mime, 'image/png');
  const show = h.events.find((e) => e.k === 'show');
  assert.deepEqual([show.fid, show.name, show.caption], ['fid-1', 'shot.png', 'the page']);
  assert.equal((await h.s.showUser({ path: 'nope.png' })).isError, true);
  h.s.o.maxFileBytes = 2;
  assert.equal((await h.s.showUser({ path: 'shot.png' })).isError, true);
  assert.equal(mimeOf('a.HTML'), 'text/html');
  assert.equal(mimeOf('a.bin'), 'application/octet-stream');
});

test('an image in a tool result is lifted out and uploaded', async () => {
  const png = Buffer.from('fakepng').toString('base64');
  const sdk = fakeSdk({ script: async function* () {
    yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: [{ type: 'text', text: 'read it' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  } });
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'result'));
  const r = h.events.find((e) => e.k === 'result');
  assert.deepEqual(r.files, ['fid-1']);
  assert.equal(h.files[0].data.toString(), 'fakepng');
  assert.doesNotMatch(JSON.stringify(h.events), /ZmFrZXBuZw/, 'no base64 image left in the event stream');
  h.s.close();
});

test('resume passes `resume`, not a new id or a title', async () => {
  const sdk = fakeSdk();
  const events = [];
  const s = new RunnerSession({
    sid: '22222222-2222-4222-8222-222222222222', cwd: tmpdir(), mode: 'acceptEdits', resume: true, sdk, z: fakeZ,
    account: 'personal', machine: 'TEST', makeEnv: () => buildSdkEnv({ parent: PARENT, token: TOKEN }),
    emit: (e) => events.push(e), delta: () => {}, upload: () => 'f',
  });
  s.start(text('again'));
  await new Promise((r) => setTimeout(r, 50));
  const opts = sdk.calls.queries[0].options;
  assert.equal(opts.resume, s.sid);
  assert.equal(opts.sessionId, undefined);
  assert.equal(opts.title, undefined);
  s.close();
});

test('FORCED FAULT: a rate_limit_event reporting paid overage stops the session', async () => {
  const sdk = fakeSdk({ script: async function* () {
    yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', isUsingOverage: true } };
    yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'should never be relayed' }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  } });
  const h = harness({ sdk });
  h.s.start(text('x'));
  await h.until(() => h.s.status === 'fault');
  assert.equal(h.events.find((e) => e.k === 'fault').code, 'overage_in_use');
  assert.equal(h.events.some((e) => e.k === 'text'), false);
  assert.ok(sdk.calls.interrupts >= 1);
});

test('usage windows are read from unifiedWindows and handed up; turns keep only a relative weight', async () => {
  const seen = [];
  const sdk = fakeSdk({ script: async function* () {
    yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.07, resetsAt: 1800000000, status: 'allowed' }, seven_day: { utilization: 0.74, resetsAt: 1800500000 }, bogus: { utilization: 'x' } } } };
    yield { type: 'result', subtype: 'success', num_turns: 2, duration_ms: 50, duration_api_ms: 40, total_cost_usd: 0.5, modelUsage: { 'claude-a': {}, 'claude-b': {} }, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } };
  } });
  const h = harness({ sdk });
  h.s.o.usage = (w) => seen.push(w);
  h.s.start(text('x'));
  await h.until(() => h.events.some((e) => e.k === 'turn'));
  assert.deepEqual(seen[0], { five_hour: { utilization: 0.07, resetsAt: 1800000000, status: 'allowed' }, seven_day: { utilization: 0.74, resetsAt: 1800500000, status: null } });
  assert.deepEqual(h.events.find((e) => e.k === 'limit').windows.seven_day.utilization, 0.74);
  const t = h.events.find((e) => e.k === 'turn');
  assert.equal(t.relative_weight, 0.5);
  assert.deepEqual(t.models, ['claude-a', 'claude-b']);
  assert.equal(t.api_ms, 40);
  assert.deepEqual(t.usage, { input: 1, output: 2, cache_read: 3, cache_write: 4 });
  h.s.close();
});

test('a launch into a missing working directory: the fault says so, in full (SDK text, cwd, stderr), after one retry (Work PC 2026-12-09)', async () => {
  const sdk = fakeSdk({ checkCwd: true });
  const logs = [];
  const { s, events, until } = harness({ sdk, extra: { retryMs: 10, log: (m) => logs.push(m) } });
  rmSync(s.o.cwd, { recursive: true, force: true });
  s.start(text('hi'));
  await until(() => events.some((e) => e.k === 'fault'));
  const f = events.find((e) => e.k === 'fault');
  assert.equal(f.code, 'preflight_failed');
  assert.match(f.detail, /^working directory missing: .* does not exist, so Claude Code could not start in it/);
  assert.ok(f.detail.includes(LAUNCH_FAILED), 'the SDK message whole, not clipped at 200 characters');
  assert.match(f.detail, /cwd .* is MISSING/);
  assert.match(f.detail, /no stderr/);
  assert.equal(sdk.calls.queries.length, 2, 'tried twice');
  assert.equal(sdk.calls.prompts.length, 0, 'no prompt was ever sent');
  assert.equal(logs.filter((l) => /preflight failed \(attempt [12]\)/.test(l)).length, 2);
});

test('a transient launch failure is retried once after a pause; the session then runs normally, its prompt sent once', async () => {
  const sdk = fakeSdk({ failLaunches: 1 });
  const { s, events, until } = harness({ sdk, extra: { retryMs: 10 } });
  s.start(text('hi'));
  await until(() => s.status === 'idle');
  assert.equal(events.filter((e) => e.k === 'fault').length, 0);
  assert.equal(sdk.calls.queries.length, 2);
  assert.equal(sdk.calls.prompts.length, 1, 'the failed attempt never took the prompt');
  s.close();
});

test('the launch detail carries the process exit code and stderr tail when the spawner saw them', async () => {
  const sdk = fakeSdk({ failLaunches: 2 });
  const { s, events, until } = harness({ sdk, extra: { retryMs: 10 } });
  const q0 = sdk.query;
  sdk.query = (a) => { const q = q0(a); s.proc = { pid: 4242, exitCode: 3221225794, signal: null, stderr: 'Error: EPERM: operation not permitted, open settings.json', error: null }; return q; };
  s.start(text('hi'));
  await until(() => events.some((e) => e.k === 'fault'));
  const f = events.find((e) => e.k === 'fault');
  assert.match(f.detail, /^could not read Claude Code's account state: Claude Code process exited with code 3221225794 \[/);
  assert.match(f.detail, /exit code 3221225794/);
  assert.match(f.detail, /cwd .* exists/);
  assert.match(f.detail, /stderr: Error: EPERM/);
});

test('a session whose preparation (the worktree) fails is a visible worktree_missing fault; no process starts', async () => {
  const sdk = fakeSdk();
  const { s, events, until } = harness({ sdk, extra: { prepare: async () => { throw new Error('worktree missing and could not be restored: no local branch x; no remote origin; none of main exists to start a fresh worktree from'); } } });
  s.start(text('hi'));
  await until(() => events.some((e) => e.k === 'fault'));
  const f = events.find((e) => e.k === 'fault');
  assert.equal(f.code, 'worktree_missing');
  assert.match(f.detail, /worktree missing and could not be restored: no local branch x/);
  assert.equal(sdk.calls.queries.length, 0);
});
