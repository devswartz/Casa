/*
 * The usage scanner: dedupe by message.id, source tagging, incremental reads
 * that never lose or double a response, and the publisher's ack discipline.
 * Synthetic transcripts only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCAN_FEATURE, ScanPublisher, Scanner, extract, mergeRow, sourceOf } from '../src/scanner.mjs';

const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';

/** One transcript line for one content block of an assistant message. */
function asst({ id, sid = SID, ts = '2026-11-30T10:00:00.000Z', out = 5, cr = 100, cw = 50, w5m = null, tool = null, agent = null, ent = 'cli', model = 'claude-opus-5-5' }) {
  const usage = { input_tokens: 3, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: cw };
  if (w5m != null) usage.cache_creation = { ephemeral_5m_input_tokens: w5m, ephemeral_1h_input_tokens: cw - w5m };
  return JSON.stringify({
    type: 'assistant', sessionId: sid, timestamp: ts, entrypoint: ent, cwd: '/srv/proj',
    ...(agent ? { isSidechain: true, agentId: agent, attributionAgent: 'Explore' } : { isSidechain: false }),
    message: { id, model, usage, content: tool ? [{ type: 'tool_use', id: `tu-${id}-${tool}`, name: tool, input: {} }] : [{ type: 'text', text: 'x' }] },
  }) + '\n';
}

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'casa-scan-'));
  mkdirSync(join(root, '-srv-proj', SID, 'subagents'), { recursive: true });
  return root;
}

test('extract: a response row; titles; no-usage lines are not responses', () => {
  const r = extract(JSON.parse(asst({ id: 'm1', tool: 'Bash', w5m: 20 }))).row;
  assert.deepEqual([r.id, r.sid, r.in, r.out, r.cr, r.cw, r.w5m, r.w1h, r.tools, r.ent, r.side], ['m1', SID, 3, 5, 100, 50, 20, 30, ['Bash'], 'cli', 0]);
  assert.equal(extract({ type: 'assistant', sessionId: SID, message: { id: 'z', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } }), null);
  assert.deepEqual(extract({ type: 'ai-title', sessionId: SID, aiTitle: 'Fix it' }), { kind: 'title', sid: SID, field: 'ai', value: 'Fix it' });
  assert.equal(extract({ type: 'user', sessionId: SID }), null);
});

test('DEDUPE: one row per message.id; output by max (streamed copies grow), tools as a union', async () => {
  const root = tree();
  const f = join(root, '-srv-proj', `${SID}.jsonl`);
  // One response written as three lines (thinking, text, tool_use), the first
  // with the partial output count — the shape real transcripts have.
  writeFileSync(f, asst({ id: 'm1', out: 1 }) + asst({ id: 'm1', out: 338, tool: 'Read' }) + asst({ id: 'm1', out: 338, tool: 'Bash' }) + asst({ id: 'm2', out: 7 }));
  const s = new Scanner({ root, statePath: null });
  const r = await s.scanOnce();
  assert.equal(r.rows.length, 2, '4 usage lines, 2 responses');
  const m1 = r.rows.find((x) => x.id === 'm1');
  assert.equal(m1.out, 338);
  assert.deepEqual(m1.tools.sort(), ['Bash', 'Read']);
  // Order-independent: merging the other way round gives the same row.
  const a = extract(JSON.parse(asst({ id: 'q', out: 1 }))).row;
  const b = extract(JSON.parse(asst({ id: 'q', out: 9, tool: 'Edit' }))).row;
  assert.deepEqual({ ...mergeRow(a, b), ts: 0 }, { ...mergeRow(b, a), ts: 0, tools: mergeRow(a, b).tools });
});

test('SOURCE TAGGING: casa ids, then non-cli entrypoints are cron, else interactive', async () => {
  assert.equal(sourceOf(SID, 'sdk-ts', new Set([SID])), 'casa');
  assert.equal(sourceOf(SID, 'sdk-cli', new Set()), 'cron', 'claude -p');
  assert.equal(sourceOf(SID, 'sdk-ts', new Set()), 'cron', 'an Agent SDK script casa did not start');
  assert.equal(sourceOf(SID, 'cli', new Set()), 'interactive');
  assert.equal(sourceOf(SID, null, new Set()), 'interactive');

  const root = tree();
  writeFileSync(join(root, '-srv-proj', `${SID}.jsonl`), asst({ id: 'a', ent: 'sdk-ts' }));
  writeFileSync(join(root, '-srv-proj', `${SID2}.jsonl`), asst({ id: 'b', sid: SID2, ent: 'sdk-cli' }));
  const s = new Scanner({ root, statePath: null });
  s.noteCasa(SID);
  const r = await s.scanOnce();
  const src = Object.fromEntries(r.sessions.map((x) => [x.sid, x.source]));
  assert.deepEqual(src, { [SID]: 'casa', [SID2]: 'cron' });
});

test('subagents: their own stream (agentId), sidechain, and the subagent type; the session stays the parent', async () => {
  const root = tree();
  writeFileSync(join(root, '-srv-proj', `${SID}.jsonl`), asst({ id: 'p1' }));
  writeFileSync(join(root, '-srv-proj', SID, 'subagents', 'agent-abc.jsonl'), asst({ id: 's1', agent: 'abc' }));
  const r = await new Scanner({ root, statePath: null }).scanOnce();
  const s1 = r.rows.find((x) => x.id === 's1');
  assert.deepEqual([s1.sid, s1.agent, s1.side, s1.atype], [SID, 'abc', 1, 'Explore']);
  assert.equal(r.sessions.length, 1);
});

test('INCREMENTAL: only appended lines are read; a half-written line waits; nothing is committed before the ack', async () => {
  const root = tree();
  const state = join(root, 'state.json');
  const f = join(root, '-srv-proj', `${SID}.jsonl`);
  writeFileSync(f, asst({ id: 'm1' }));
  const s = new Scanner({ root, statePath: state });
  const r1 = await s.scanOnce();
  assert.equal(r1.rows.length, 1);
  // Not committed: the same rows come back (casa never acked them).
  assert.equal((await s.scanOnce()).rows.length, 1);
  await s.commit(r1.cursor);
  assert.equal((await s.scanOnce()).rows.length, 0, 'nothing new');
  const line = asst({ id: 'm2' });
  appendFileSync(f, line.slice(0, 40));             // a write in progress
  const r2 = await s.scanOnce();
  assert.equal(r2.rows.length, 0, 'an incomplete line is never parsed');
  await s.commit(r2.cursor);
  appendFileSync(f, line.slice(40));
  const r3 = await s.scanOnce();
  assert.deepEqual(r3.rows.map((x) => x.id), ['m2']);
  await s.commit(r3.cursor);
  // A restarted runner reads its offsets back.
  const again = new Scanner({ root, statePath: state });
  assert.equal((await again.scanOnce()).rows.length, 0);
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).v, 1);
  // A file that shrank (rewritten) is re-read from the start; casa's dedupe absorbs it.
  writeFileSync(f, asst({ id: 'm9' }));
  assert.deepEqual((await again.scanOnce()).rows.map((x) => x.id), ['m9']);
});

test('backfill is batched: maxRows stops at a line boundary and the rest follows', async () => {
  const root = tree();
  const f = join(root, '-srv-proj', `${SID}.jsonl`);
  writeFileSync(f, Array.from({ length: 25 }, (_, i) => asst({ id: `m${i}` })).join(''));
  const s = new Scanner({ root, statePath: null });
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    const r = await s.scanOnce({ maxRows: 10 });
    for (const x of r.rows) seen.add(x.id);
    await s.commit(r.cursor);
    if (!r.more) break;
  }
  assert.equal(seen.size, 25);
});

test('a missing projects dir is an empty scan, not a crash', async () => {
  const r = await new Scanner({ root: join(tmpdir(), 'no-such-dir-casa'), statePath: null }).scanOnce();
  assert.deepEqual([r.files, r.rows.length], [0, 0]);
});

function fakeLink() {
  const l = new EventEmitter();
  l.durable = [];
  l.sendDurable = (f) => l.durable.push(f);
  return l;
}
const until = async (p, ms = 2000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };

test('publisher: silent unless casa advertises scan1; one batch in flight; commits only on ack', async () => {
  const root = tree();
  writeFileSync(join(root, '-srv-proj', `${SID}.jsonl`), Array.from({ length: 5 }, (_, i) => asst({ id: `m${i}` })).join(''));
  const scanner = new Scanner({ root, statePath: null });
  const link = fakeLink();
  const pub = new ScanPublisher({ scanner, link, account: 'personal', intervalMs: 20, maxRows: 2 });
  link.emit('ready', { type: 'welcome' });          // an older casa: no features
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(link.durable.length, 0, 'never sends a kind this casa would drop');

  link.emit('ready', { type: 'welcome', features: [SCAN_FEATURE] });
  await until(() => link.durable.length === 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(link.durable.length, 1, 'waits for the ack');
  const f = link.durable[0];
  assert.deepEqual([f.type, f.v, f.account, f.rows.length], ['scan', 1, 'personal', 2]);
  // Ack each batch; the next follows only then, until all five are out.
  for (let i = 0; i < 10 && link.durable.flatMap((x) => x.rows).length < 5; i++) {
    const n = link.durable.length;
    link.emit('acked', link.durable[n - 1].id);
    await until(() => link.durable.length === n + 1);
  }
  assert.equal(link.durable.length, 3, '2 + 2 + 1 rows');
  const ids = new Set(link.durable.flatMap((x) => x.rows.map((r) => r.id)));
  assert.equal(ids.size, 5, 'every response sent, none twice');
  pub.stop();
});

test('LINK: a dropped connection does not end the process (the reconnect timer keeps it alive)', async () => {
  // A child with nothing but a Link pointed at a port nobody listens on. If
  // the reconnect timer were unref'd, the child would exit 0 on the first
  // failed connect; it must still be running.
  const link = fileURLToPath(new URL('../src/link.mjs', import.meta.url));
  const code = `
    import { Link } from ${JSON.stringify(link)};
    const l = new Link({ url: 'ws://127.0.0.1:9/x', runnerId: 'ct105', secret: 'k'.repeat(40), hello: () => ({}) });
    l.on('down', () => process.stdout.write('down\\n'));
    l.start();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let exited = null;
  child.stdout.on('data', (b) => { out += b; });
  child.on('exit', (c) => { exited = c; });
  await until(() => out.includes('down'), 5000);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(exited, null, 'the runner must survive a dropped link');
  child.kill();
});
