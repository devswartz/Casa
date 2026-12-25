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
  COMPACT_MARGIN, CONTEXT_DEFAULTS, MIN_AT, ROTATE_MARK, compactAtFor, compactEnv, contextConfig, conversationOf, idleCompactMs, noteCompaction, noteResponse, kindOf, nudgeDecision, nudgeText, parseTokens, rotateDue,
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
  // Claude Code's own order for a /compact (probed on 2.1.354): status, boundary, a result with local_command; no usage.
  if (/^\/compact/.test(text)) {
    yield { type: 'system', subtype: 'status', status: 'compacting' };
    await new Promise((r) => setTimeout(r, 40));
    yield { type: 'system', subtype: 'status', status: null, compact_result: 'success' };
    yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 60_000, post_tokens: 6_000 } };
    yield { type: 'result', subtype: 'success', num_turns: 0, local_command: 'compact', usage: { input_tokens: 0, output_tokens: 0 } };
    return;
  }
  if (text === 'slow') await new Promise((r) => setTimeout(r, 60));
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
  assert.deepEqual(CONTEXT_DEFAULTS, { workerAt: 150_000, managerAt: 300_000, phoneAt: 0, nudgeAt: 150_000, nudgeEvery: 50_000, idleCompactAt: 80_000, idleCompactMin: 50, rotateHours: 48, rotateCompactions: 3 });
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
  assert.ok(h.logs.some((l) => /^context: workers compact at 150K, managers at 300K, phone sessions at Claude Code default; managers nudged from 150K, every 50K; idle managers compacted from 80K after 50 min; told to rotate after 48 h or 3 compactions$/.test(l)));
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
  const list = await h.call(MGR, 'list_workers', { detail: true });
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
  assert.equal((await h.call(MGR, 'list_workers', { detail: true })).data.self.compactions, 1);

  // A manager handing off is not nudged.
  t.get(MGR).state = 'rotating';
  t.nudgeContext(Object.assign(t.get(MGR), { ctx: 400_000 }));
  assert.equal(t.notices.get(MGR), undefined);
});

// ------------------------------------------------- manager idle and age ---

test('idle compaction: only at or over idleCompactAt, after idleCompactMin minutes; 0 turns it off; env and config set it unclamped', () => {
  const cfg = { ...CONTEXT_DEFAULTS };
  assert.equal(idleCompactMs(79_999, cfg), null);
  assert.equal(idleCompactMs(80_000, cfg), 50 * 60_000);
  assert.equal(idleCompactMs(NaN, cfg), null);
  assert.equal(idleCompactMs(500_000, { ...cfg, idleCompactAt: 0 }), null);
  assert.equal(idleCompactMs(500_000, { ...cfg, idleCompactMin: 0 }), null);
  const c = contextConfig({ CASA_MANAGER_IDLE_COMPACT_AT: '40k', CASA_MANAGER_IDLE_COMPACT_MIN: '45' }, { compact: { rotateHours: 24, rotateCompactions: 0 } });
  assert.deepEqual([c.idleCompactAt, c.idleCompactMin, c.rotateHours, c.rotateCompactions], [40_000, 45, 24, 0], 'not clamped to MIN_AT like the compaction points');
});

test('rotate nudge: past 48 h or 3 compactions, once per 24 h; either cap 0 is off', () => {
  const H = 3_600_000;
  const now = 1_800_000_000_000;
  const cfg = { ...CONTEXT_DEFAULTS };
  assert.equal(rotateDue({ started: now - 47 * H, compactions: 2, now, last: null }, cfg), null);
  assert.match(rotateDue({ started: now - 49 * H, compactions: 0, now, last: null }, cfg), /^This manager session is 49 h old: rotate_self \(Hand off\) at your next phase end/);
  assert.match(rotateDue({ started: now - H, compactions: 3, now, last: null }, cfg), /has compacted 3 times/);
  assert.match(rotateDue({ started: now - 50 * H, compactions: 4, now, last: null }, cfg), /is 50 h old and has compacted 4 times/);
  assert.equal(rotateDue({ started: now - 50 * H, compactions: 4, now, last: now - 23 * H }, cfg), null, 'told under 24 h ago');
  assert.ok(rotateDue({ started: now - 50 * H, compactions: 4, now, last: now - 25 * H }, cfg));
  assert.equal(rotateDue({ started: now - 500 * H, compactions: 9, now, last: null }, { ...cfg, rotateHours: 0, rotateCompactions: 0 }), null);
});

test('manager rotate nudge rides its next input once; never for a worker or sub-manager', async () => {
  const h = setup();
  await h.startManager();
  const t = h.r.team;
  const me = t.get(MGR);
  me.started = Date.now() - 49 * 3_600_000;
  t.nudgeContext(me);
  assert.equal(t.notices.get(MGR)?.length, 1);
  assert.ok(t.notices.get(MGR)[0].startsWith(ROTATE_MARK));
  assert.ok(h.logs.some((l) => /told to rotate_self/.test(l)), h.logs.filter((l) => /rotate/.test(l)).join('\n'));
  const sent = await h.say('next');
  assert.match(sent, /This manager session is 49 h old: rotate_self/);
  t.nudgeContext(me);
  assert.equal(t.notices.get(MGR), undefined, 'not again within 24 h');
  const sub = { ...me, sid: 'eeeeeeee-5555-4555-8555-555555555555', parent: MGR, rotateNudged: null };
  t.nudgeContext(sub);
  assert.equal(t.notices.get(sub.sid), undefined);
});

test('manager idle: over 80K at turn end, it is sent /compact once after the idle delay (same session), then idle-closes as usual; under it, it just closes', async () => {
  const h = setup({ extra: { idleMinutes: 0.004 } });   // ~240 ms ordinary idle close
  await h.startManager();
  h.r.team.ctxCfg.idleCompactMin = 0.002;                // ~120 ms for the test
  const s0 = h.r.live(MGR);
  await h.say('ctx 120000');
  const before = h.sdk.calls.prompts.length;
  await until(() => h.sdk.calls.prompts.some((m, i) => i >= before && textOf(m) === '/compact'), 2000, 'the idle /compact');
  assert.equal(h.r.live(MGR), s0, 'the same session: nothing closed or restarted');
  assert.ok(h.logs.some((l) => /idle \d+ min with 120K of context: compacting before the prompt cache expires/.test(l)));
  assert.ok(h.link.durable.some((f) => f.type === 'ev' && f.sid === MGR && f.e.k === 'note' && /compacting before the prompt cache expires/.test(f.e.text) && !f.e.compact));
  await until(() => !h.r.live(MGR) || h.r.live(MGR).closed, 3000, 'the ordinary idle close afterwards');
  assert.equal(h.sdk.calls.prompts.filter((m) => textOf(m) === '/compact').length, 1, 'once');

  // A small context: no compaction, just the idle close.
  await h.say('ctx 20000');
  const n0 = h.sdk.calls.prompts.length;
  await until(() => !h.r.live(MGR) || h.r.live(MGR).closed, 3000, 'idle close');
  assert.equal(h.sdk.calls.prompts.slice(n0).some((m) => textOf(m) === '/compact'), false);
});

test('manager idle: a message before the delay cancels the idle compaction (never interrupts a turn)', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  await h.startManager();
  h.r.team.ctxCfg.idleCompactMin = 0.005;                // ~300 ms
  await h.say('ctx 120000');
  await h.say('ctx 30000');                              // within the delay; the new turn ends small
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(h.sdk.calls.prompts.some((m) => textOf(m) === '/compact'), false);
  h.r.live(MGR)?.close();
});

// ------------------------------------- compact only what compaction can shrink ---

const compacts = (h) => h.sdk.calls.prompts.filter((m) => /^\/compact/.test(textOf(m))).length;
const compactEvents = (h) => h.link.durable.filter((f) => f.type === 'ev' && f.e.k === 'user' && f.e.text === '/compact').length;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('conversation size: the fixed base is learned from the first response, and again after each compaction; a synthetic response says nothing', () => {
  const n = { ctx: null, ctxPost: 0 };                    // a new session
  noteResponse(n, 110_000);
  assert.equal(conversationOf(n), 0);
  noteResponse(n, 200_000);
  assert.equal(conversationOf(n), 90_000);
  noteCompaction(n, 5_000);
  assert.equal(conversationOf(n), 5_000, 'known exactly until the next response');
  noteResponse(n, 0);
  assert.equal(conversationOf(n), 5_000);
  noteResponse(n, 117_000);
  assert.deepEqual([n.ctx, n.ctxBase, conversationOf(n)], [117_000, 112_000, 5_000]);
  assert.equal(conversationOf({ ctx: 120_000 }), 120_000, 'base never seen: all of it counts');
  assert.equal(conversationOf({ ctx: null }), null);
});

test('RESUME AFTER A COMPACTION: an idle manager compacted once is not compacted again when Devon returns, though its base alone is over 80K', async () => {
  const h = setup({ extra: { idleMinutes: 0.004 } });    // ~240 ms ordinary idle close
  await h.startManager('ctx 110000');                    // the base: 110K before anything was said
  h.r.team.ctxCfg.idleCompactMin = 0.002;                // ~120 ms
  const closed = () => until(() => !h.r.live(MGR), 3000, 'idle close');
  await h.say('ctx 200000');                             // 90K of conversation
  await until(() => compacts(h) === 1, 2000, 'the idle /compact');
  await closed();
  for (const ctx of [117_000, 119_000]) {                // Devon returns, twice; each time it goes idle and closes
    await h.say(`ctx ${ctx}`);
    await closed();
  }
  assert.equal(compacts(h), 1, 'a short, already compacted conversation is left alone');
  // The base survives the runner's own restart: it is in the saved node.
  assert.equal(h.r.team.get(MGR).ctxBase, 111_000);
  // Real growth still compacts.
  await h.say('ctx 200000');
  await until(() => compacts(h) === 2, 2000, 'compacted once it has grown');
  await closed();
});

test('SINGLE FLIGHT: two rapid "compact first" messages run exactly one /compact, and both messages arrive in order', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  await h.startManager();
  await h.say('ctx 200000');
  const compact = () => h.req('send', { sid: MGR, cwd: h.repo, content: '/compact', from: 'casa' });
  const msg = (text) => h.req('send', { sid: MGR, cwd: h.repo, content: [{ type: 'text', text }], from: 'devon' });
  h.r.live(MGR).push('slow');                            // a turn is running: its result must not free the slot
  const a = await compact(); await msg('one');
  const b = await compact(); await msg('two');
  assert.equal(a.data.skipped, undefined);
  assert.match(b.data.skipped, /already queued or running/);
  assert.match((await h.call(MGR, 'compact_self')).data, /^Not queued: /);
  assert.equal(compactEvents(h), 0, 'nothing in the chat log for a /compact that was not sent');
  await until(() => /two$/.test(textOf(h.sdk.calls.prompts.at(-1))) && h.r.live(MGR)?.status === 'idle', 4000, 'both messages');
  assert.deepEqual(h.sdk.calls.prompts.slice(-4).map((m) => textOf(m).split('\n').at(-1)), ['slow', '/compact', 'one', 'two']);
  assert.equal(compacts(h), 1);
  // Over, and something was said since: a deliberate Compact works again; straight after it there is nothing to compact.
  assert.equal((await compact()).data.skipped, undefined);
  await until(() => h.r.live(MGR).compactQueued === false, 2000, 'compacted');
  assert.match((await compact()).data.skipped, /nothing was said since/);
  assert.equal(compacts(h), 2);
  h.r.live(MGR).close();
});

test('SINGLE FLIGHT on a closed session: two sends at once resume it once and compact once', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  await h.startManager();
  await h.say('ctx 200000');
  h.r.live(MGR).close();
  await until(() => !h.r.live(MGR), 2000, 'closed');
  const q0 = h.sdk.calls.queries.length;
  const compact = () => h.req('send', { sid: MGR, project: 'proj', cwd: h.repo, content: '/compact', from: 'casa', team: { role: 'manager' } });
  const r = await Promise.all([compact(), compact()]);
  assert.ok(r.every((x) => x.ok), JSON.stringify(r));
  assert.equal(r.filter((x) => x.data.skipped).length, 1);
  await until(() => compacts(h) === 1 && !h.r.live(MGR).compactQueued, 2000, 'compacted');
  await pause(50);
  assert.equal(compacts(h), 1);
  assert.equal(h.sdk.calls.queries.length, q0 + 1, 'one process');
  h.r.live(MGR).close();
});

test('a refused compaction or an interrupt frees the slot; Devon\'s own typed /compact goes the same way, with its instructions', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  await h.startManager();
  const s = h.r.live(MGR);
  s.compactQueued = true;
  s.noteCompact({ type: 'result', subtype: 'success' });
  assert.equal(s.compactQueued, true, 'the turn before it ended');
  s.noteCompact({ type: 'system', subtype: 'status', status: 'compacting' });
  s.noteCompact({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Not enough messages to compact.' });
  s.noteCompact({ type: 'result', subtype: 'success', local_command: 'compact' });
  assert.deepEqual([s.compactQueued, s.compactRunning], [false, false]);
  s.compactQueued = true;
  await s.interrupt();
  assert.equal(s.compactQueued, false);
  const typed = () => h.req('send', { sid: MGR, cwd: h.repo, content: [{ type: 'text', text: '/compact keep the plan' }], from: 'devon' });
  assert.equal((await typed()).data.skipped, undefined);
  assert.ok((await typed()).data.skipped);
  assert.ok(h.link.durable.some((f) => f.type === 'ev' && f.e.k === 'note' && /^\/compact not sent: /.test(f.e.text)), 'he is told');
  await until(() => !s.compactQueued, 2000, 'compacted');
  assert.deepEqual(h.sdk.calls.prompts.map(textOf).filter((t) => /compact/.test(t)), ['/compact keep the plan']);
  s.close();
});

// --------------------------------------------- a new manager session starts at zero ---

const NEXT = 'eeeeeeee-5555-4555-8555-555555555555';
/** An old manager with 3 compactions, told to rotate and to compact an hour ago. */
const wornOut = async (h) => {
  await h.startManager();
  const t = h.r.team;
  const old = t.get(MGR);
  Object.assign(old, { compactions: 3, lastCompact: { at: 1, trigger: 'auto', pre: 160_000, post: 20_000 }, ctx: 215_000, lastText: 'old words' });
  t.nudgeContext(old);
  assert.ok(old.rotateNudged && old.ctxNudged);
  assert.equal(t.notices.get(MGR).length, 2);
  return t;
};
const startsAtZero = (n) => {
  assert.deepEqual([n.compactions ?? 0, n.lastCompact ?? null, n.ctxNudged ?? null, n.rotateNudged ?? null, n.lastText === 'old words'], [0, null, null, null, false]);
};

test('HAND OFF: the new manager does not inherit the old one\'s compactions, nor its "compact now" and "rotate" notices; Devon\'s setting changes still arrive', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  const t = await wornOut(h);
  t.notice(MGR, 'Devon turned ask before deploy OFF');
  const res = await h.req('handoff_team', { sid: MGR, new_sid: NEXT, content: [{ type: 'text', text: 'carry on' }], team: { role: 'manager' } });
  assert.equal(res.ok, true, res.error);
  startsAtZero(t.get(NEXT));
  assert.deepEqual(t.notices.get(NEXT), ['Devon turned ask before deploy OFF']);
  await until(() => h.r.live(NEXT)?.status === 'idle', 4000, 'the new manager\'s first turn');
  await pause(20);
  assert.equal(t.notices.get(NEXT).some((x) => x.startsWith(ROTATE_MARK)), false, 'not told to rotate after its first turn');
  h.r.live(NEXT).close();
});

test('ROTATE: the new manager starts at zero compactions and is not told to rotate again after its first turn', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  const t = await wornOut(h);
  t.rotate(t.get(MGR), 'Goal: ship r. Nothing is running. Next: merge and then deploy.');
  const sid = t.get(MGR).next;
  startsAtZero(t.get(sid));
  t.turnEnded(t.get(MGR), { subtype: 'success' });
  await until(() => h.r.live(sid)?.status === 'idle', 4000, 'the new manager\'s first turn');
  await pause(20);
  assert.equal(t.notices.get(sid), undefined);
  h.r.live(sid).close();
});

test('UNKNOWN BASE: a refused /compact ("Not enough messages") shows the conversation is small, so it is not tried again after every idle spell', async () => {
  const h = setup({ extra: { idleMinutes: 5 } });
  await h.startManager();
  const t = h.r.team;
  const n = t.get(MGR);
  const refused = (error) => t.observe(n, { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: error });
  Object.assign(n, { ctx: 120_000, ctxBase: null, ctxPost: null });   // from a state file written before the base was kept
  assert.ok(t.idleCompactPlan(MGR) > 0);
  refused('API Error: overloaded');
  assert.ok(t.idleCompactPlan(MGR) > 0, 'any other failure says nothing about the size');
  t.observe(n, { type: 'result', subtype: 'success', local_command: 'compact', result: 'Error: Not enough messages to compact.' });
  assert.equal(t.idleCompactPlan(MGR), null, 'said in the result when the status carries no reason');
  n.ctxPost = null;
  refused('Not enough messages to compact.');
  assert.equal(t.idleCompactPlan(MGR), null);
  assert.equal(n.ctx, 120_000, 'the context itself did not change');
  noteResponse(n, 121_000);
  assert.deepEqual([n.ctxBase, t.idleCompactPlan(MGR)], [121_000, null]);
  // A known base is never overwritten by a refusal.
  Object.assign(n, { ctx: 215_000, ctxBase: 110_000, ctxPost: null });
  refused('Not enough messages to compact.');
  assert.equal(conversationOf(n), 105_000);
  h.r.live(MGR).close();
});
