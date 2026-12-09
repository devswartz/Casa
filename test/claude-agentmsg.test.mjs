import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentPreview, agentSender, agentTitle, groupAgentRuns } from '../web/assets/claude-agentmsg.js';
import { agentOpen, logHtml } from '../web/assets/claude-view.js';

const HDR = '[From the Church Platform manager (Work PC); answer with message_project({project: "casa"}) if it needs one.]\n\n';
const xp = (t, extra = {}) => ({ k: 'user', text: HDR + t, by: 'Church Platform manager', agent: 'Church Platform manager', xp: true, ...extra });
const devon = (t) => ({ k: 'user', text: t, by: 'devon' });
const team = (t) => ({ k: 'user', text: `[team] ${t}`, by: 'runner' });
const ev = (list) => list.map((e, i) => ({ seq: i + 1, ts: 0, e }));

test('agentSender: real fields first, prefix as fallback, Devon never', () => {
  assert.deepEqual(agentSender(xp('hi')), { key: 'm:Church Platform|Work PC', label: 'Church Platform manager', machine: 'Work PC', kind: 'manager' });
  assert.equal(agentSender({ k: 'user', text: HDR + 'old event, no flags' }).kind, 'manager');
  assert.equal(agentSender(xp('x', { text: 'no header at all' })).label, 'Church Platform manager');
  assert.equal(agentSender({ k: 'user', text: 'hello', by: 'agent-c6', agent: 'agent-c6' }).kind, 'agent');
  assert.equal(agentSender(team('Updates from your workers')).kind, 'team');
  assert.equal(agentSender(devon('hello')), null);
  assert.equal(agentSender(devon('[team] typed by Devon')), null);
  assert.equal(agentSender({ k: 'user', text: 'pause notice', by: 'runner' }), null);
  assert.equal(agentSender({ k: 'user', text: '/compact', by: 'devon', command: true }), null);
  assert.equal(agentSender({ k: 'text', text: 'x' }), null);
});

test('agentPreview drops the routing header and clips to ~80 characters', () => {
  assert.equal(agentPreview(xp('Status:\n  all   green')), 'Status: all green');
  assert.equal(agentPreview(team('Worker a done')), 'Worker a done');
  const p = agentPreview(xp('x'.repeat(300)));
  assert.equal(p.length, 81);
  assert.ok(p.endsWith('…'));
});

test('groupAgentRuns: same sender merges, others and Devon break the run', () => {
  const items = ev([xp('a'), xp('b'), devon('hi'), xp('c'), team('t1'), team('t2'), xp('d', { text: HDR.replace('Church Platform', 'Other') + 'd' })]);
  const g = groupAgentRuns(items);
  assert.deepEqual(g.map((x) => x.items?.length ?? 'item'), [2, 'item', 1, 2, 1]);
  assert.equal(agentTitle(g[0].sender, 2), 'Church Platform manager · 2 messages');
  assert.equal(agentTitle(g[0].sender, 1), 'Church Platform manager (Work PC)');
});

test('logHtml: collapsed row, full text only when opened, Devon untouched', () => {
  agentOpen.clear();
  const events = ev([devon('what is up?'), xp('SECRET-LONG-BODY '.repeat(40)), xp('second'), { k: 'text', text: 'reply' }]);
  const h = logHtml(events);
  assert.match(h, /class="cuser"/);
  assert.match(h, /Church Platform manager · 2 messages/);
  assert.match(h, /aria-expanded="false"/);
  assert.equal((h.match(/class="cagent/g) || []).length, 1);
  assert.ok(!h.includes('SECRET-LONG-BODY'), 'full text stays out of the page while collapsed');
  assert.ok(!h.includes('cuser agent'));
  agentOpen.add('a-2');
  const o = logHtml(events);
  assert.match(o, /aria-expanded="true"/);
  assert.match(o, /SECRET-LONG-BODY/);
  assert.match(o, /\[From the Church Platform manager/); // the full text, unchanged
  agentOpen.clear();
});

test('logHtml: a single message shows its preview', () => {
  agentOpen.clear();
  const h = logHtml(ev([team('Updates from your workers: casa-1 done')]));
  assert.match(h, /Team update/);
  assert.match(h, /<s>Updates from your workers: casa-1 done<\/s>/);
});
