/*
 * Context control (src/context.mjs): where each kind of session compacts
 * (Claude Code's CLAUDE_CODE_AUTO_COMPACT_WINDOW, set per session), the
 * manager's context nudge, and compactions made visible. Scripted SDK
 * (spends nothing), synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { normalize } from '../src/normalize.mjs';
import {
  COMPACT_MARGIN, CONTEXT_DEFAULTS, MIN_AT, compactAtFor, compactEnv, contextConfig, kindOf, nudgeDecision, nudgeText, parseTokens,
} from '../src/context.mjs';
import { makeRepo } from './git-repo.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const MGR = 'cccccccc-3333-4333-8333-333333333333';
const PHONE = 'dddddddd-4444-4444-8444-444444444444';
const textOf = (msg) => (typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const isWorker = (o) => /You are a WORKER/.test(o.systemPrompt?.append ?? '');
const usageMsg = (ctx) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, cache_read_input_tokens: ctx - 10, cache_creation_input_tokens: 0, output_tokens: 5 } } });

// "ctx N": the main thread's prompt is N tokens. "compact": Claude Code compacts 160K -> 20K.
async function* script(msg, options) {
  const text = textOf(msg);
  if (isWorker(options)) { yield { type: 'result', subtype: 'success', num_turns: 1 }; return; }
  const c = /ctx (\d+)/.exec(text);
  if (/(^|\n)do compact$/.test(text)) {
    yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 160_000, post_tokens: 20_000 } };
    yield usageMsg(21_000);
  } else yield usageMsg(c ? Number(c[1]) : 5_000);
  yield { type: 'result', subtype: 'success', num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } };
}

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}

function setup({ extra = {}, parentEnv = {} } = {}) {
  const { base, repo } = makeRepo();
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: [{ name: 'proj', path: repo }], worktreeRoot: join(base, 'worktrees'), ...extra,
  }));
  const sdk = fakeSdk({ script });
  // The real CLI answers getContextUsage from its env; the fake does the same arithmetic.
  const q0 = sdk.query;
  sdk.query = (a) => Object.assign(q0(a), {
    getContextUsage: async () => {
      const w = Number(a.options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) || 1_000_000;
      return { model: 'claude-test', maxTokens: w, rawMaxTokens: w, autoCompactThreshold: w - COMPACT_MARGIN, isAutoCompactEnabled: true };
    },
  });
  const link = fakeLink();
  const logs = [];
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: (m) => logs.push(m), wakeDebounceMs: 5, parentEnv: { PATH: process.env.PATH, HOME: tmpdir(), ...parentEnv } });
  link.emit('ready', { type: 'welcome', features: ['scan1', 'team1'] });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const optsOf = (sid) => [...sdk.calls.queries].reverse().find((q) => (q.options.sessionId ?? q.options.resume) === sid)?.options;
  const call = async (sid, name, args = {}) => {
    const res = await optsOf(sid).mcpServers.casa.tools.find((t) => t.name === name).handler(args);
    const t = res.content[0].text;
    let data; try { data = JSON.parse(t); } catch { data = t; }
    return { error: res.isError ? t : null, data };
  };
  const startManager = async (text = 'lead') => {
    const res = await req('start', { sid: MGR, project: 'proj', mode: 'default', content: [{ type: 'text', text }], title: 'lead', team: { role: 'manager', ask_deploy: false } });
    assert.equal(res.ok, true, res.error);
    await until(() => r.live(MGR)?.status === 'idle', 4000, 'manager idle');
  };
  const say = async (text) => {
    const before = sdk.calls.prompts.length;
    const res = await req('send', { sid: MGR, cwd: repo, mode: 'default', content: [{ type: 'text', text }], from: 'devon' });
    assert.equal(res.ok, true, res.error);
    await until(() => sdk.calls.prompts.length > before && r.live(MGR)?.status === 'idle', 4000, 'turn done');
    await new Promise((res2) => setTimeout(res2, 10));   // turnEnded runs in a microtask
    return textOf(sdk.calls.prompts.at(-1));
  };
  return { r, sdk, link, logs, req, call, optsOf, startManager, say, repo };
}

// ------------------------------------------------------------- pure parts ---

test('context settings: defaults, config "compact", env wins, "150k" accepted, nonsense warned and ignored, floor at Claude Code\'s minimum', () => {
  assert.deepEqual(contextConfig({}, {}), { ...CONTEXT_DEFAULTS });
  assert.deepEqual(CONTEXT_DEFAULTS, { workerAt: 150_000, managerAt: 300_000, phoneAt: 0, nudgeAt: 150_000, nudgeEvery: 50_000 });
  assert.equal(parseTokens('150k'), 150_000);
  assert.equal(parseTokens('1M'), 1_000_000);
  assert.equal(parseTokens(' 200000 '), 200_000);
  assert.ok(Number.isNaN(parseTokens('lots')));
  const warns = [];
  const c = contextConfig(
    { CASA_COMPACT_WORKER_AT: '120k', CASA_MANAGER_NUDGE_EVERY: 'often', CASA_COMPACT_PHONE_AT: '10000' },
    { compact: { workerAt: 180_000, managerAt: 0, nudgeAt: '200K' } },
    (m) => warns.push(m),
  );
  assert.equal(c.workerAt, 120_000, 'env over config');
  assert.equal(c.managerAt, 0, 'config 0 = Claude Code default');
  assert.equal(c.nudgeAt, 200_000);
  assert.equal(c.nudgeEvery, 50_000, 'nonsense ignored');
  assert.equal(c.phoneAt, MIN_AT, 'under the CLI floor: raised to it');
  assert.equal(warns.length, 2, warns.join(' | '));
});

test('kinds and env: worker/deploy and managers get CLAUDE_CODE_AUTO_COMPACT_WINDOW = threshold + 33K; 0 sets nothing', () => {
  assert.equal(kindOf(null), 'phone');
  assert.equal(kindOf({ role: 'manager' }), 'manager');
  assert.equal(kindOf({ role: 'manager', parent: 'x' }), 'manager', 'a sub-manager is a manager');
  assert.equal(kindOf({ role: 'worker', parent: 'x' }), 'worker');
  assert.equal(kindOf({ role: 'deploy', parent: 'x' }), 'worker');
  const cfg = { ...CONTEXT_DEFAULTS };
  assert.equal(compactAtFor('worker', cfg), 150_000);
  assert.equal(compactAtFor('manager', cfg), 300_000);
  assert.equal(compactAtFor('phone', cfg), 0);
  // Verified against Claude Code 2.1.333: window 183000 -> getContextUsage().autoCompactThreshold 150000.
  assert.deepEqual(compactEnv(150_000), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '183000' });
  assert.deepEqual(compactEnv(0), {});
});

test('nudge decision: first at 150K, again only per 50K of growth, starts over once the context falls below', () => {
  const cfg = { ...CONTEXT_DEFAULTS };
  const seq = [[100_000, false], [150_000, true], [180_000, false], [199_999, false], [200_000, true], [240_000, false], [40_000, false], [160_000, true]];
  let last = null;
  for (const [ctx, want] of seq) {
    const d = nudgeDecision(ctx, last, cfg);
    assert.equal(d.nudge, want, `at ${ctx}`);
    last = d.last;
  }
  assert.equal(nudgeDecision(900_000, null, { ...cfg, nudgeAt: 0 }).nudge, false, 'nudgeAt 0 = never');
  assert.match(nudgeText(162_400, cfg), /^Your context is 162K tokens \(over 150K\): compact_self now, or rotate_self \(Hand off\) at the next phase end/);
});

test('normalize: a compaction note carries trigger and sizes', async () => {
  const [e] = await normalize({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 152_300, post_tokens: 19_800 } });
  assert.equal(e.k, 'note');
  assert.equal(e.text, 'Conversation compacted automatically: 152K -> 20K tokens');
  assert.deepEqual(e.compact, { trigger: 'auto', pre: 152_300, post: 19_800 });
  const [m] = await normalize({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
  assert.equal(m.text, 'Conversation compacted');
});

// ------------------------------------------------------------ the runner ---

test('runner: a worker compacts at 150K, a manager at 300K, a phone session at Claude Code\'s default; each checked once and logged', async () => {
  const h = setup();
  await h.startManager();
  assert.equal(h.optsOf(MGR).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000');
  const w = await h.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] } });
  assert.equal(w.error, null, w.error);
  await until(() => h.optsOf(w.data.sid), 4000, 'worker launched');
  assert.equal(h.optsOf(w.data.sid).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '183000');
  const d = await h.call(MGR, 'start_worker', { task: 'deploy it', role: 'deploy', scope: { paths: ['.'] } });
  assert.equal(d.error, null, d.error);
  await until(() => h.optsOf(d.data.sid), 4000, 'deploy launched');
  assert.equal(h.optsOf(d.data.sid).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '183000', 'a deploy worker too');
  const res = await h.req('start', { sid: PHONE, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'hi' }], title: 'chat' });
  assert.equal(res.ok, true, res.error);
  await until(() => h.r.live(PHONE)?.status === 'idle', 4000, 'phone idle');
  assert.equal(h.optsOf(PHONE).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  await until(() => h.logs.some((l) => l.startsWith(`session ${w.data.sid.slice(0, 8)} auto-compacts at 150K`)), 4000, 'worker check logged');
  assert.ok(h.logs.some((l) => l.startsWith(`session ${MGR.slice(0, 8)} auto-compacts at 300K`)), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => l.includes(PHONE.slice(0, 8)) && /auto-compacts/.test(l)), 'nothing set, nothing checked');
  assert.ok(h.logs.some((l) => /^context: workers compact at 150K, managers at 300K, phone sessions at Claude Code default; managers nudged from 150K, every 50K$/.test(l)));
});

test('runner: config extraEnv CLAUDE_CODE_AUTO_COMPACT_WINDOW wins; env CASA_COMPACT_WORKER_AT=0 leaves workers on the default', async () => {
  const a = setup({ extra: { extraEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' } } });
  await a.startManager();
  assert.equal(a.optsOf(MGR).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000');
  assert.ok(!a.logs.some((l) => /auto-compacts at/.test(l)), 'the box owner chose it: not second-guessed');
  const b = setup({ parentEnv: { CASA_COMPACT_WORKER_AT: '0' } });
  await b.startManager();
  const w = await b.call(MGR, 'start_worker', { task: 'do x', scope: { paths: ['a.txt'] } });
  await until(() => b.optsOf(w.data.sid), 4000, 'worker launched');
  assert.equal(b.optsOf(w.data.sid).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(b.optsOf(MGR).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000');
});

test('runner: config.jsonc "compact" reaches the runner (parseConfig keeps it)', async () => {
  const h = setup({ extra: { compact: { managerAt: '200k', nudgeAt: 0 } } });
  await h.startManager();
  assert.equal(h.optsOf(MGR).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '233000');
  assert.equal(h.r.team.ctxCfg.nudgeAt, 0);
});

test('runner: a threshold Claude Code does not honour is a WARNING line', async () => {
  const h = setup();
  const q1 = h.sdk.query;
  h.sdk.query = (a) => Object.assign(q1(a), { getContextUsage: async () => ({ model: 'm', maxTokens: 1_000_000, rawMaxTokens: 1_000_000, autoCompactThreshold: 967_000, isAutoCompactEnabled: true }) });
  await h.startManager();
  await until(() => h.logs.some((l) => /^WARNING session cccccccc: Claude Code compacts at 967K, not the 300K asked for/.test(l)), 4000, 'warning');
});

test('manager nudge: past 150K it rides the NEXT input (no turn of its own), once per 50K, never while rotating; compactions counted', async () => {
  const h = setup();
  await h.startManager();
  const t = h.r.team;
  assert.equal(t.get(MGR).ctx, 5_000);
  assert.equal(t.notices.get(MGR), undefined);

  const prompts0 = h.sdk.calls.prompts.length;
  await h.say('ctx 160000');
  assert.equal(t.get(MGR).ctx, 160_000);
  assert.equal(t.notices.get(MGR)?.length, 1, 'queued as a notice');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.sdk.calls.prompts.length, prompts0 + 1, 'no extra turn was started for it');
  assert.ok(h.logs.some((l) => l === `manager ${MGR.slice(0, 8)} context 160K: told to compact_self or rotate_self`));

  // Devon's next message carries it, in front of his words; not shown as its own event.
  const sent = await h.say('ctx 170000');
  assert.match(sent, /^\[team\] Your context is 160K tokens \(over 150K\): compact_self now/);
  assert.match(sent, /ctx 170000$/);
  assert.equal(t.get(MGR).ctx, 170_000);
  assert.equal(t.notices.get(MGR), undefined, '170K is under 160K + 50K: not again');

  await h.say('ctx 215000');
  const list = await h.call(MGR, 'list_workers');
  assert.match(list.data.notice, /Your context is 215K tokens/, 'a manager tool result carries it too');
  assert.equal(list.data.self.context_tokens, 215_000);

  // Claude Code compacts: counted, the context drops, the nudge starts over.
  await h.say('do compact');
  assert.equal(t.get(MGR).compactions, 1);
  assert.equal(t.get(MGR).lastCompact.trigger, 'auto');
  assert.equal(t.get(MGR).ctxNudged, null);
  assert.ok(h.logs.some((l) => l === `session ${MGR.slice(0, 8)} compacted (auto): 160K -> 20K tokens; compaction 1 of this process`));
  const note = h.link.durable.find((f) => f.type === 'ev' && f.sid === MGR && f.e.k === 'note' && f.e.compact);
  assert.equal(note.e.text, 'Conversation compacted automatically: 160K -> 20K tokens');
  const turn = h.link.durable.filter((f) => f.type === 'ev' && f.sid === MGR && f.e.k === 'turn').at(-1);
  assert.deepEqual([turn.e.context, turn.e.compactions], [21_000, 1], 'each turn event carries the context size and compactions');
  assert.equal((await h.call(MGR, 'list_workers')).data.self.compactions, 1);

  // A manager handing off is not nudged.
  t.get(MGR).state = 'rotating';
  t.nudgeContext(Object.assign(t.get(MGR), { ctx: 400_000 }));
  assert.equal(t.notices.get(MGR), undefined);
});
