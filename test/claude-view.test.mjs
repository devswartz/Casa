/*
 * The Claude page's rendering: diffs, the transcript's grouping, the
 * approval cards, the usage line — and that nothing Claude writes can inject
 * markup into casa's own origin. Synthetic content only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  askHtml, badge, buildLog, composerHtml, diffHtml, diffLines, listHtml, logHtml, md, mediaHtml, sessionHeadHtml, usageLine,
} from '../web/assets/claude-view.js';

const ev = (list) => list.map((e, i) => ({ seq: i + 1, ts: 0, e }));

test('diffLines finds the change and keeps the rest', () => {
  const d = diffLines('a\nb\nc', 'a\nB\nc');
  assert.deepEqual(d, [{ t: ' ', s: 'a' }, { t: '-', s: 'b' }, { t: '+', s: 'B' }, { t: ' ', s: 'c' }]);
  assert.deepEqual(diffLines('', 'x').filter((r) => r.t === '+').map((r) => r.s), ['x']);
  const html = diffHtml('one\ntwo', 'one\nthree');
  assert.match(html, /\+1/);
  assert.match(html, /−1/);
  assert.match(html, /class="dl del"><i>-<\/i><span>two/);
});

test('long unchanged runs fold away', () => {
  const a = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  const b = a.replace('line 20', 'LINE 20');
  const html = diffHtml(a, b);
  assert.match(html, /unchanged lines/);
  assert.ok((html.match(/class="dl "/g) || []).length <= 8);
});

test('markdown is escaped first; only http(s) links survive', () => {
  const out = md('Hello <script>alert(1)</script> **bold** `x<y` [ok](https://example.com) [bad](javascript:alert(1))\n\n```js\n<img onerror=x>\n```');
  assert.doesNotMatch(out, /<script>/);
  assert.doesNotMatch(out, /<img/);
  assert.doesNotMatch(out, /href="javascript/);
  assert.match(out, /<b>bold<\/b>/);
  assert.match(out, /<code>x&lt;y<\/code>/);
  assert.match(out, /href="https:\/\/example.com"/);
  assert.match(out, /<pre class="code"><code>&lt;img onerror=x&gt;/);
});

test('tool input from Claude is escaped wherever it is drawn', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const html = logHtml(ev([
    { k: 'tool', id: 't1', name: 'Bash', input: { command: evil } },
    { k: 'tool', id: 't2', name: 'Edit', input: { file_path: evil, old_string: evil, new_string: 'x' } },
    { k: 'tool', id: 't3', name: evil, input: { a: evil } },
  ]));
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(askHtml({ rid: evil, tool: 'Bash', input: { command: evil }, title: evil }), /<img src=x/);
});

test('the transcript groups results with calls and a subagent\'s steps under it', () => {
  const events = ev([
    { k: 'user', text: 'go' },
    { k: 'tool', id: 'agent1', name: 'Task', input: { description: 'Find the bug', subagent_type: 'Explore', prompt: 'look' } },
    { k: 'tool', id: 'sub1', name: 'Grep', input: { pattern: 'TODO' }, parent: 'agent1' },
    { k: 'result', id: 'sub1', text: 'a.js:1', parent: 'agent1' },
    { k: 'text', text: 'inside', parent: 'agent1' },
    { k: 'result', id: 'agent1', text: 'Found it' },
    { k: 'tool', id: 'b1', name: 'Bash', input: { command: 'ls' } },
    { k: 'result', id: 'b1', text: 'a\nb', error: false },
  ]);
  const log = buildLog(events);
  assert.equal(log.top.length, 3, 'user, the Task card, the Bash card');
  assert.equal(log.kids.get('agent1').length, 2, 'the Grep (its result rides on it) and the text');
  const html = logHtml(events);
  assert.match(html, /Subagent · Explore/);
  assert.match(html, /2 steps inside/);
  assert.match(html, /<code>ls<\/code>/);
  assert.match(html, /Output · 2 lines/);
});

test('TodoWrite becomes a checklist; Edit a diff; show_user an inline image; Read images inline', () => {
  const file = { fid: 'f', name: 'shot.png', mime: 'image/png', size: 9, url: '/api/v1/s/cfile/f?exp=1&sig=s' };
  const html = logHtml(ev([
    { k: 'tool', id: 'td', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress', activeForm: 'Doing b' }] } },
    { k: 'tool', id: 'e', name: 'Edit', input: { file_path: '/x.js', old_string: 'a', new_string: 'b' } },
    { k: 'tool', id: 's', name: 'mcp__casa__show_user', input: { path: 'shot.png' } },
    { k: 'show', fid: 'f', file, caption: 'the page' },
    { k: 'tool', id: 'r', name: 'Read', input: { file_path: '/p/pic.png' } },
    { k: 'result', id: 'r', text: '', files_meta: [file] },
  ]));
  assert.match(html, /1\/2 done/);
  assert.match(html, /Doing b/);
  assert.match(html, /class="diff"/);
  assert.equal((html.match(/<img src="\/api\/v1\/s\/cfile\/f/g) || []).length, 2, 'the shown image and the one Claude read');
  assert.doesNotMatch(html, /mcp__casa__show_user|casa · show_user/, 'the show_user call itself is not drawn twice');
  assert.match(html, /the page/);
});

test('a call waiting on Devon is drawn once: placeholder above, the card below', () => {
  const events = ev([
    { k: 'tool', id: 'tu1', name: 'Bash', input: { command: 'make deploy' } },
    { k: 'ask', rid: 'r1', tool: 'Bash', input: { command: 'make deploy' }, tool_use_id: 'tu1' },
  ]);
  const html = logHtml(events);
  assert.match(html, /ctool wait/);
  assert.match(html, /waiting for you/);
  assert.doesNotMatch(html, /make deploy/, 'the command lives in the approval card only');
  const after = logHtml(ev([...events.map((x) => x.e), { k: 'answered', rid: 'r1', behavior: 'allow' }, { k: 'result', id: 'tu1', text: 'ok' }]));
  assert.match(after, /<code>make deploy<\/code>/);
});

test('a call a later turn passed by reads "did not finish", never "running…" forever', () => {
  const html = logHtml(ev([
    { k: 'tool', id: 'x', name: 'Bash', input: { command: 'sleep 99' } },
    { k: 'status', status: 'lost' },
    { k: 'user', text: 'carry on' },
    { k: 'tool', id: 'y', name: 'Bash', input: { command: 'ls' } },
  ]));
  assert.equal((html.match(/did not finish/g) || []).length, 1);
  assert.equal((html.match(/running…/g) || []).length, 1, 'the call still in flight is still running');
});

test('HTML a session shows is sandboxed without same-origin', () => {
  const html = mediaHtml({ name: 'r.html', mime: 'text/html', size: 1, url: '/u' });
  assert.match(html, /<iframe src="\/u" sandbox="allow-scripts"/);
  assert.doesNotMatch(html, /allow-same-origin/);
  assert.match(mediaHtml({ name: 'a.zip', mime: 'application/zip', size: 2048, url: '/z' }), /download="a.zip"/);
  assert.match(mediaHtml(null), /unavailable/);
});

test('approval cards: a tool, a question with its options, a plan', () => {
  const tool = askHtml({ rid: 'r1', tool: 'Bash', input: { command: 'rm -rf build' }, canAlways: true });
  assert.match(tool, /data-act="deny"/);
  assert.match(tool, /data-act="allow"/);
  assert.match(tool, /Always this session/);
  assert.doesNotMatch(askHtml({ rid: 'r', tool: 'Bash', input: {} }), /allow-always/);
  const q = askHtml({ rid: 'r2', tool: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'Pick', multiSelect: true, options: [{ label: 'A', description: 'first' }, { label: 'B', description: '' }] }] } });
  assert.match(q, /type="checkbox" name="q0" value="A"/);
  assert.match(q, /Something else/);
  const plan = askHtml({ rid: 'r3', tool: 'ExitPlanMode', input: { plan: '1. do it' } });
  assert.match(plan, /Approve, auto-accept edits/);
  assert.match(plan, /Keep planning/);
});

test('the list: grouped by project, waiting first in the verdict, offline badge, refusals shown', () => {
  const ov = {
    runners: [{ id: 'ct105', account: 'personal', machine: 'CT105', online: false, last_seen: Date.now() - 600_000, projects: [], usage: null }],
    sessions: [
      { id: 'a', runner: 'ct105', project: 'home', title: 'One', status: 'waiting', machine: 'CT105', account: 'personal', last_activity: Date.now(), pending: 1 },
      { id: 'b', runner: 'ct105', project: 'thymble', title: 'Two', status: 'idle', machine: 'CT105', account: 'personal', last_activity: Date.now() },
    ],
    rejected: [{ at: Date.now(), claimed: 'ghost', reason: 'unknown runner' }],
    push: { configured: false },
  };
  const html = listHtml(ov);
  assert.match(html, /1 waiting for you/);
  assert.match(html, /home<s>1/);
  assert.match(html, /thymble<s>1/);
  assert.equal((html.match(/cbadge off">Offline/g) || []).length, 2);
  assert.match(html, /claiming to be <b>ghost<\/b>/);
  assert.match(html, /Push is not configured/);
  assert.match(html, /data-new type="button" disabled/, 'no online runner, no new session');
});

test('every list group toggles: a header button with aria-expanded and a chevron, state from `closed`', () => {
  const ov = {
    runners: [{ id: 'ct105', account: 'personal', machine: 'CT105', online: true, projects: [], usage: null }],
    sessions: [{ id: 'a', runner: 'ct105', project: 'home', title: 'One', status: 'idle', machine: 'CT105', account: 'personal', last_activity: Date.now() }],
  };
  const ext = { ct105: { sessions: [{ id: 'z', title: 'Over there', cwd: '/home/agent', last: Date.now(), live: true }] } };
  const open = listHtml(ov, ext);
  assert.match(open, /<button class="cgh" type="button" data-group="p:home" aria-expanded="true">/);
  assert.match(open, /<button class="cgh" type="button" data-group="ext:ct105" aria-expanded="true">.*Elsewhere on CT105/);
  assert.equal((open.match(/class="cchev"/g) || []).length, 2, 'a chevron on every group');
  assert.match(open, /data-ext-open="ct105\/z"/);
  assert.doesNotMatch(open, / hidden>/);

  const shut = listHtml(ov, ext, Date.now(), { 'ext:ct105': true, 'p:home': true });
  assert.match(shut, /class="cgroup shut"><h3><button class="cgh" type="button" data-group="p:home" aria-expanded="false">/);
  assert.match(shut, /class="cgroup ext shut"><h3><button class="cgh" type="button" data-group="ext:ct105" aria-expanded="false">/);
  assert.equal((shut.match(/<div class="cgb" hidden>/g) || []).length, 2, 'bodies stay in the DOM, hidden, so a tap can reopen without a repaint');

  // Not loaded yet: the same header, collapsed, and a tap fetches.
  const unloaded = listHtml(ov, {});
  assert.match(unloaded, /class="cgroup ext shut"><h3><button class="cgh" type="button" data-ext="ct105" aria-expanded="false">/);
});

test('app.js keeps the collapsed set across repaints and toggles the header in place', () => {
  const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../web/assets/app.js'), 'utf8');
  assert.equal((app.match(/listHtml\(CL\.ov, CL\.ext, Date\.now\(\), CL\.closed\)/g) || []).length, 2, 'both the list and the sidebar');
  assert.match(app, /t\.closest\('\[data-group\]'\)/);
  assert.match(app, /setAttribute\('aria-expanded', String\(open\)\)/);
});

test('no dollar figure anywhere; usage reads as the subscription windows', () => {
  const ov = { runners: [{ id: 'ct105', account: 'personal', machine: 'CT105', online: true, projects: [], models: [],
    usage: { windows: { five_hour: { utilization: 0.07 }, seven_day: { utilization: 0.74 } }, at: Date.now() } }], sessions: [] };
  const s = { id: 'x', runner: 'ct105', project: 'p', machine: 'CT105', account: 'personal', title: 't', status: 'idle', mode: 'default', tokens_in: 1200, tokens_out: 300, cost_usd: 12.5 };
  const all = listHtml(ov) + sessionHeadHtml(s, ov, true)
    + logHtml(ev([{ k: 'turn', subtype: 'success', usage: { input: 1, output: 2 }, relative_weight: 3.21, cost: 3.21 }]));
  assert.doesNotMatch(all, /\$/);
  assert.doesNotMatch(all, /3\.21|12\.5/);
  assert.match(usageLine(ov.runners[0].usage), /^5h 7% · 7d 74% · as of /);
  assert.equal(usageLine(null), '');
});

test('the fault and offline states are loud, and the composer stands down', () => {
  const s = { id: 'x', runner: 'r', project: 'p', machine: 'CT105', account: 'personal', title: 't', status: 'fault', mode: 'default', fault: 'api_key_in_use: init reports apiKeySource=ANTHROPIC_API_KEY' };
  const head = sessionHeadHtml(s, { runners: [] }, false);
  assert.match(head, /Stopped by the billing guard/);
  assert.match(head, /is offline/);
  assert.match(badge('fault', false), /billing guard.*Offline/);
  assert.match(composerHtml({ online: false, status: 'idle' }), /disabled/);
  assert.match(composerHtml({ online: true, status: 'running' }), /data-stop/);
  const slash = composerHtml({ online: true, status: 'idle', commands: [{ name: 'review', description: 'Review' }, { name: 'compact', description: 'c' }], slash: 'rev' });
  assert.match(slash, /\/review/);
  assert.doesNotMatch(slash, /\/compact/);
});
