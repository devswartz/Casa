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
  LIVE_MS, askHtml, badge, bucketOf, buildLog, composerHtml, diffHtml, diffLines, extComposer, extHeadHtml, extState,
  extViewState, homeVerdict, listHtml, logHtml, machineName, md, mediaHtml, mergeSessions, newHtml, runnerState,
  attachVerdict, isHeic, offlineKind, limitNote, sessionHeadHtml, usageLine, whenLabel,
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
  assert.doesNotMatch(tool, /allow-always|Always this session/, 'no "always": it never covered the next command');
  const q = askHtml({ rid: 'r2', tool: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'Pick', multiSelect: true, options: [{ label: 'A', description: 'first' }, { label: 'B', description: '' }] }] } });
  assert.match(q, /type="checkbox" name="q0" value="A"/);
  assert.match(q, /Something else/);
  const plan = askHtml({ rid: 'r3', tool: 'ExitPlanMode', input: { plan: '1. do it' } });
  assert.match(plan, /Approve, auto-accept edits/);
  assert.match(plan, /Keep planning/);
});

const NOW = new Date(2026, 11, 1, 15, 0).getTime(); // 3 PM local, so "today" and "yesterday" are fixed
const HL = { id: 'ct105', account: 'personal', machine: 'HomeLab', online: true, since: NOW - 3600_000,
  projects: [{ name: 'home', path: '/home/agent' }, { name: 'thymble', path: '/home/agent/thymble' }], usage: null };
const WP = { id: 'workpc', account: 'work', machine: 'Work PC', online: false, last_seen: NOW - 600_000,
  projects: [{ name: 'site', path: 'C:\\Users\\dev\\site' }], usage: null };
const casaRow = (o) => ({ runner: 'ct105', project: 'home', status: 'idle', machine: 'CT105', account: 'personal', ...o });

test('the list is ONE list: casa\'s sessions and the machines\' own, interleaved newest first', () => {
  const ov = { runners: [HL, WP], sessions: [
    casaRow({ id: 'c1', title: 'casa new', last_activity: NOW - 60_000 }),
    casaRow({ id: 'c2', title: 'casa old', last_activity: NOW - 5 * 3600_000 }),
  ] };
  const ext = { ct105: { sessions: [
    { id: 'e1', title: 'terminal newest', cwd: '/home/agent/thymble/app', last: NOW - 10_000, live: true },
    { id: 'e2', title: 'terminal middle', cwd: '/home/agent', last: NOW - 3600_000, live: false },
    { id: 'c1', title: 'a stale copy of a taken-over one', cwd: '/home/agent', last: NOW, live: false },
  ] }, workpc: { sessions: [{ id: 'w1', title: 'work', cwd: 'c:/users/dev/site/src', last: NOW - 7200_000, live: false }] } };
  const items = mergeSessions(ov, ext, NOW);
  assert.deepEqual(items.map((i) => i.id), ['e1', 'c1', 'e2', 'w1', 'c2']);
  assert.equal(items.filter((i) => i.id === 'c1').length, 1, 'casa owns a taken-over session; never listed twice');
  assert.equal(items.find((i) => i.id === 'c1').kind, 'casa');
  assert.equal(items.find((i) => i.id === 'e1').project, 'thymble', 'the deepest project wins');
  assert.equal(items.find((i) => i.id === 'w1').project, 'site', 'Windows paths match without case or slash direction');

  // The home: casa's chats are Projects rows; the machines' own are In terminals, live first, then the newest.
  const html = listHtml(ov, ext, NOW);
  const proj = html.slice(html.indexOf('<b>Projects</b>'), html.indexOf('<b>In terminals</b>'));
  assert.ok(proj.indexOf('casa new') > 0 && proj.indexOf('casa new') < proj.indexOf('casa old'), 'newest chat first');
  assert.doesNotMatch(proj, /terminal/);
  const term = html.slice(html.indexOf('<b>In terminals</b>'));
  assert.ok(term.indexOf('terminal newest') < term.indexOf('terminal middle') && term.indexOf('terminal middle') < term.indexOf('>work<'));
  assert.doesNotMatch(term, /stale copy/, 'a taken-over session is casa\'s');
  assert.match(term, /<span>1 live · 2 earlier<\/span><button type="button" class="hact" data-terminals>All 3 \(history\)<\/button>/);
  assert.doesNotMatch(html, /data-filter|cselhint|data-select/, 'no filter segment, no select hint');
});

test('live vs resumable: a live pid or a write in the last 2 min is watch-only; else resumable if its machine is up', () => {
  assert.equal(LIVE_MS, 120_000, 'the same window as the runner');
  assert.equal(extState({ live: true, last: NOW - 86_400_000 }, true, NOW), 'idle', 'a running pid, quiet for days: idle in its terminal, still watch-only');
  assert.equal(extState({ live: true, last: NOW - 5 * 60_000 }, true, NOW), 'live', 'a running pid, quiet only 5 min');
  assert.equal(extState({ live: false, last: NOW - 90_000 }, true, NOW), 'live', 'written 90 s ago: still live here even if the snapshot said not');
  assert.equal(extState({ live: false, last: NOW - 3 * 60_000 }, true, NOW), 'resumable');
  assert.equal(extState({ live: false, last: NOW - 3 * 60_000 }, false, NOW), 'offline');
  assert.equal(extState({ live: true }, false, NOW), 'live', 'live wins over offline: it is still someone else\'s');

  // The session page fails closed until the runner has answered.
  assert.equal(extViewState(null, true), 'loading');
  assert.equal(extViewState({ error: 'boom' }, true), 'error');
  assert.equal(extViewState({ live: true, events: [] }, true), 'live');
  assert.equal(extViewState({ live: false, events: [] }, false), 'offline');
  assert.equal(extViewState({ live: false, events: [] }, true), 'resumable');
  for (const st of ['loading', 'error', 'live', 'offline']) {
    const c = extComposer(st, 'HomeLab', { error: 'boom' });
    assert.ok(c.lock && !c.notice, `${st} locks the composer`);
    const html = composerHtml({ online: st !== 'offline', status: 'idle', ...c });
    assert.match(html, /<textarea[^>]* disabled>/);
    assert.match(html, /csend" data-send aria-label="Send" disabled/);
    assert.match(html, /class="cnote lock"/);
  }
  assert.match(extComposer('live', 'HomeLab').lock, /running in a terminal on HomeLab.*watch-only/);
  const go = extComposer('resumable', 'HomeLab');
  assert.equal(go.lock, undefined);
  assert.equal(go.notice, 'Continuing a session started in the terminal');
  const open = composerHtml({ online: true, status: 'idle', ...go });
  assert.doesNotMatch(open, / disabled/);
  assert.match(open, /class="cnote"><svg[^]*Continuing a session started in the terminal/);

  // The rows say the same thing.
  const ov = { runners: [HL], sessions: [] };
  const ext = { ct105: { sessions: [
    { id: 'l', title: 'busy', cwd: '/home/agent', last: NOW - 20_000, live: false },
    { id: 'r', title: 'quiet', cwd: '/home/agent', last: NOW - 3600_000, live: false },
  ] } };
  const html = listHtml(ov, ext, NOW);
  assert.match(html, /class="trow live"><button class="tbody" type="button" data-ext-open="ct105\/l"><span class="tdot run">/);
  assert.match(html, /class="trow"><button class="tbody" type="button" data-ext-open="ct105\/r"><span class="tdot">/);
  assert.equal((html.match(/tdot run/g) || []).length, 1);
  const head = extHeadHtml({ runner: 'ct105', item: mergeSessions(ov, ext, NOW)[0], state: 'live', ov });
  assert.match(head, /<b>busy<\/b><s>home · HomeLab<\/s>.*In terminal/);
});

test('the home\'s header: "Claude", "+" for New, and a verdict only when something is wrong', () => {
  const ov = { runners: [HL, WP, { ...HL, id: 'x', machine: 'Broken', fault: { code: 'api_key_in_use', detail: 'apiKeySource=ANTHROPIC_API_KEY' } }],
    sessions: [], rejected: [{ at: NOW - 60_000, claimed: 'workpc', reason: 'bad secret' }, { at: NOW, claimed: 'ghost', reason: 'unknown runner' }] };
  assert.equal(runnerState(HL, ov), 'on');
  assert.equal(runnerState(WP, { rejected: [] }), 'off');
  assert.equal(runnerState(WP, ov), 'bad', 'offline AND being refused: something is wrong, not just off');
  assert.equal(runnerState(ov.runners[2], ov), 'bad');
  assert.deepEqual(homeVerdict(ov), ['bad', '1 billing-guard fault']);
  assert.deepEqual(homeVerdict({ runners: [HL, WP], sessions: [] }), ['off', 'Work PC offline']);
  assert.deepEqual(homeVerdict({ runners: [WP], sessions: [] }), ['bad', 'No machine is online']);
  assert.deepEqual(homeVerdict({ runners: [], sessions: [] }), ['bad', 'No runners configured']);
  assert.equal(homeVerdict({ runners: [HL], sessions: [] }), null, 'healthy: no verdict at all');

  const list = listHtml(ov, {}, NOW);
  assert.match(list, /<div class="hhead"><h1>Claude<\/h1><button type="button" class="hverdict bad" data-usage[^>]*><i><\/i><span>1 billing-guard fault<\/span><\/button><button class="hplus" data-new type="button" aria-label="New session"/);
  assert.doesNotMatch(listHtml({ runners: [HL], sessions: [] }, {}, NOW), /hverdict/);
  // The machine chips and popover are gone (Usage → Machines has them); refusals for a known runner live there too.
  assert.doesNotMatch(list, /data-pop|class="cpop|class="cind|class="cnew/);
  assert.match(list, /claiming to be <b>ghost<\/b>/);
  assert.doesNotMatch(list, /claiming to be <b>workpc<\/b>/);
});
test('machine names everywhere: what the runner reports, never a stored id like CT105', () => {
  const ov = { runners: [HL], sessions: [casaRow({ id: 'a', title: 'One', last_activity: NOW, mode: 'default', status: 'waiting', pending: 1 })] };
  assert.equal(machineName(HL, ov), 'HomeLab');
  assert.equal(machineName({ id: 'ct105', machine: null }, { sessions: [{ runner: 'ct105', machine: 'HomeLab' }] }), 'HomeLab', 'before its hello: the stored name');
  const all = listHtml(ov, {}, NOW) + sessionHeadHtml(ov.sessions[0], ov, true) + sessionHeadHtml(ov.sessions[0], ov, false)
    + newHtml({ runners: [HL, { ...WP, online: true }] });
  assert.doesNotMatch(all, /CT105/);
  assert.match(sessionHeadHtml(ov.sessions[0], ov, true), /<s><i class="cst \w+"><\/i>Needs you · HomeLab/);
  assert.doesNotMatch(listHtml(ov, {}, NOW), /personal/, 'no account in the list');
  assert.match(listHtml(ov, {}, NOW), /class="prow wait"[^]*Needs your answer/);
});

test('Projects rows: most recent first (needing you does not jump); a tile per project; the day buckets still read right', () => {
  const ov = { runners: [HL], sessions: [
    casaRow({ id: 'a', title: 'Quiet one', status: 'done', last_activity: NOW - 120_000 }),
    casaRow({ id: 'b', title: 'Asks', status: 'waiting', pending: 2, last_activity: NOW - 60 * 60_000 }),
    casaRow({ id: 'c', title: 'Last night', status: 'idle', last_activity: NOW - 20 * 3600_000 }),
    casaRow({ id: 'd', title: 'Busy', status: 'running', last_activity: NOW - 30 * 60_000 }),
  ] };
  const html = listHtml(ov, {}, NOW);
  const order = ['Quiet one', 'Busy', 'Asks', 'Last night'].map((t) => html.indexOf(`<s>· ${t}</s>`));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
  assert.match(html, /<span class="hsec"|<div class="hsec"><b>Projects<\/b><span>4<\/span>/);
  assert.match(html, /class="prow wait"[^]*class="ptile"[^]*2 need your answer/);
  assert.match(html, /<b>home<\/b><s>· Quiet one<\/s>[^]*<span class="pst"><i class="pdot idle"><\/i>2m<\/span>/);
  assert.doesNotMatch(html.slice(0, html.indexOf('<b>In terminals</b>')), /HomeLab/, 'one machine: its name is not repeated on every row');
  assert.equal(bucketOf(NOW - 60_000, NOW), 'today');
  assert.equal(bucketOf(NOW - 20 * 3600_000, NOW), 'yesterday');
  assert.equal(bucketOf(NOW - 3 * 86_400_000, NOW), 'week');
  assert.equal(bucketOf(NOW - 30 * 86_400_000, NOW), 'older');
  assert.equal(whenLabel(NOW - 4 * 60_000, NOW), '4m ago');
  assert.doesNotMatch(whenLabel(NOW - 20 * 3600_000, NOW), /ago/, 'under Yesterday, the clock');
});
test('the home\'s order: Needs you, Projects, Usage, In terminals, then Archive', () => {
  const ov = { runners: [HL], sessions: [casaRow({ id: 'a', title: 'One', last_activity: NOW })],
    needs: [{ id: 'n1', kind: 'fault', sid: 'a', title: 'One', project: 'home', at: NOW, headline: 'Stopped', body: '' }],
    accounts: [{ name: 'personal', limits: null, as_of: null, online: true, problems: [], machines: [] }] };
  const ext = { ct105: { sessions: [{ id: 'z', title: 'Older', cwd: '/home/agent', last: NOW - 20 * 3600_000, live: false }] } };
  const html = listHtml(ov, ext, NOW);
  const at = ['id="cl-needs"', '<b>Projects</b>', '<b>Usage</b>', '<b>In terminals</b>', 'data-archive-page'].map((k) => html.indexOf(k));
  assert.ok(at.every((x) => x > 0), String(at));
  assert.deepEqual([...at].sort((x, y) => x - y), at);
  // Nothing needs him: the section takes no room at all.
  assert.doesNotMatch(listHtml({ ...ov, needs: [] }, ext, NOW), /cl-needs/);
  // A machine still being asked says so.
  const looking = listHtml({ runners: [HL], sessions: [] }, {}, NOW);
  assert.match(looking, /Looking for terminal sessions on HomeLab/);
  assert.match(looking, /No projects yet/);
  // A machine that failed to list says so, in red, rather than looking empty.
  assert.match(listHtml({ runners: [HL], sessions: [] }, { ct105: { error: 'timeout' } }, NOW), /class="terr">Could not list terminal sessions on HomeLab: timeout/);
});
test('app.js: the home is wired (badge, needs, edit, terminals, archive); a send to a terminal session takes it over first', () => {
  const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../web/assets/app.js'), 'utf8');
  assert.equal((app.match(/listHtml\(CL\.ov, CL\.ext, Date\.now\(\), CL\.closed, claudeListUi\(\)\)/g) || []).length, 2, 'the phone home and the desktop column draw the same home');
  assert.match(app, /\$\{k === 'claude' \? tabBadgeHtml\(needsCount\(CL\.ov, CL\.agents\)\) : /, 'the Claude tab carries the needs count');
  assert.match(app, /if \(f\.type === 'overview'\) \{\n    CL\.ov = f;\n    claudeBadge\(\);/, 'and follows every overview');
  assert.match(app, /claudeWireNeeds\(el\);/);
  assert.match(app, /if \(t\.closest\('\.cn'\)\) return;/, 'a needs card is never opened by the row handler underneath');
  assert.match(app, /if \(claudeListBusy\(\)\) \{ CL\.listDirty = true; return; \}/, 'no repaint under a typed answer');
  for (const k of ['data-proj-edit', 'data-terminals', 'data-archive-page']) assert.match(app, new RegExp(`t\\.closest\\('\\[${k}\\]'\\)`));
  assert.doesNotMatch(app, /CL\.ui\.filter|data-pop|USAGE_BUTTON|selectBarHtml|teamPanelHtml/, 'the old filter, popover, select mode and team panel are gone');
  // Belt and braces: even if the composer were enabled, only a resumable session is sent to.
  assert.match(app, /if \(extViewState\(CL\.extView\.x, true\) !== 'resumable'\) \{ banner\(/, 'a send to a session still live in its terminal is refused, and says so');
  const sendExt = app.slice(app.indexOf('async function claudeSendExt'), app.indexOf('async function claudeSendExt') + 1500);
  assert.ok(sendExt.indexOf('/takeover') > 0 && sendExt.indexOf('/takeover') < sendExt.indexOf('/message'), 'take-over, then the message');
  assert.match(sendExt, /confirm: true/);
  assert.doesNotMatch(app, /data-takeover|confirmSheet\(\{\s*title: 'Take over/, 'no modal');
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
  assert.match(badge('fault', false), /billing guard.*Runner offline/);
  assert.match(composerHtml({ online: false, status: 'idle' }), /disabled/);
  assert.match(composerHtml({ online: true, status: 'running' }), /data-stop/);
  const slash = composerHtml({ online: true, status: 'idle', commands: [{ name: 'review', description: 'Review' }, { name: 'compact', description: 'c' }], slash: 'rev' });
  assert.match(slash, /\/review/);
  assert.doesNotMatch(slash, /\/compact/);
});

test('pending images: thumbnail strip with remove buttons, count and a visible rejection note', () => {
  const html = composerHtml({ online: true, status: 'idle', draft: { images: [{ preview: 'data:image/jpeg;base64,AA' }, { preview: 'data:image/jpeg;base64,BB' }], note: 'x.bmp is a BMP image' } });
  assert.equal((html.match(/data-rm-img=/g) || []).length, 2);
  assert.match(html, /aria-label="Remove image 2"/);
  assert.match(html, /2\/6/);
  assert.match(html, /role="alert".*x\.bmp/s);
  assert.doesNotMatch(composerHtml({ online: true, status: 'idle', draft: {} }), /cthumbs/);
});

test('attachVerdict: images re-encoded, limits and odd types explained, never silent', () => {
  assert.equal(attachVerdict({ name: 'a.jpg', type: 'image/jpeg', size: 20e6 }, 0), 'image'); // big photo: shrunk, not rejected
  assert.equal(attachVerdict({ name: 'IMG.HEIC', type: 'image/heic', size: 1 }, 0), 'image');
  assert.equal(attachVerdict({ name: 'IMG.HEIC', type: '', size: 1 }, 0), 'image');
  assert.equal(attachVerdict({ name: 'a.gif', type: 'image/gif', size: 1e6 }, 0), 'gif');
  assert.match(attachVerdict({ name: 'a.gif', type: 'image/gif', size: 9e6 }, 0).error, /4\.5 MB/);
  assert.match(attachVerdict({ name: 'a.png', type: 'image/png', size: 1 }, 6).error, /Only 6 images/);
  assert.match(attachVerdict({ name: 'a.bmp', type: 'image/bmp', size: 1 }, 0).error, /BMP/);
  assert.equal(attachVerdict({ name: 'a.pdf', type: 'application/pdf', size: 1 }, 0), 'file');
  assert.equal(isHeic({ name: 'x.heif', type: '' }), true);
});

test('transcript folds steps between messages into one row; asks, replies and limits stay out of it', () => {
  const ev = (e, n) => ({ seq: n, e });
  const events = [
    ev({ k: 'user', text: 'go' }, 1),
    ev({ k: 'thinking', text: 'hm' }, 2),
    ev({ k: 'tool', id: 'a', name: 'mcp__casa__start_worker', input: {} }, 3),
    ev({ k: 'result', id: 'a', text: 'ok' }, 4),
    ev({ k: 'tool', id: 'b', name: 'mcp__casa__merge_worker', input: {} }, 5),
    ev({ k: 'result', id: 'b', text: 'x', error: true }, 6),
    ev({ k: 'note', text: 'Started worker w1' }, 7),
    ev({ k: 'limit', info: { status: 'allowed_warning', utilization: 0.9, type: 'five_hour' } }, 8),
    ev({ k: 'tool', id: 'c', name: 'Grep', input: {} }, 9),
    ev({ k: 'text', text: 'All done' }, 10),
  ];
  const html = logHtml(events);
  assert.equal((html.match(/class="csteps/g) || []).length, 1);
  assert.match(html, /4 steps · started 1 worker · merged 1/);
  assert.match(html, /csteps live bad/);
  assert.match(html, /class="cuser"/);
  assert.match(html, /All done/);
  assert.ok(html.indexOf('csteps') > html.indexOf('cuser') && html.indexOf('csteps') < html.indexOf('All done'));
  assert.doesNotMatch(html.replace(/<details class="csteps[\s\S]*?<\/details>/, ''), /Subscription limit/);
  assert.match(limitNote(events), /Subscription limit.*allowed_warning/);
  assert.equal(limitNote([ev({ k: 'limit', info: { status: 'allowed', utilization: 0.1 } }, 1)]), '');
  // a call waiting on the user is never folded
  const waiting = logHtml([ev({ k: 'tool', id: 'q', name: 'AskUserQuestion', input: {} }, 1), ev({ k: 'ask', rid: 'r1', tool_use_id: 'q', tool: 'AskUserQuestion' }, 2)]);
  assert.match(waiting, /ctool wait/);
  assert.doesNotMatch(waiting, /csteps/);
});

test('Projects: managers quiet for 24 h+ sit behind "See older (N)" and are all reachable', async () => {
  const { listHtml, splitOlder, homeProjects } = await import('../web/assets/claude-view.js');
  const NOW = 1e12, H = 3600e3;
  const mk = (id, title, ago) => ({ id, title, project: title, runner: 'ct105', role: 'manager', status: 'done', created_at: 1, last_activity: NOW - ago, archived: 0, parent_id: null, root_id: id, depth: 0 });
  const ov = { runners: [{ id: 'ct105', online: true }], sessions: [mk('a1', 'FreshOne', H), mk('b2', 'StaleOne', 30 * H), mk('c3', 'StaleTwo', 50 * H)], needs: [] };
  const s = splitOlder(homeProjects(ov), NOW);
  assert.equal(s.recent.length, 1); assert.equal(s.older.length, 2);
  const closed = listHtml(ov, {}, NOW);
  assert.match(closed, /See older \(2\)/); assert.ok(!closed.includes('StaleOne'));
  const open = listHtml(ov, {}, NOW, {}, { older: true });
  assert.match(open, /Hide older/); assert.ok(open.includes('StaleOne') && open.includes('StaleTwo') && open.includes('FreshOne'));
  assert.ok(!listHtml({ ...ov, sessions: [ov.sessions[0]] }, {}, NOW).includes('See older'));
  assert.match(listHtml({ ...ov, sessions_truncated: 3 }, {}, NOW), /3 older worker sessions are kept out of this list\. Open a project for its full team, or archive the finished ones\./);
  assert.match(listHtml({ ...ov, sessions_truncated: 3 }, {}, NOW), /data-arch-old>Archive finished workers older than 5 days/);
  assert.match(listHtml({ ...ov, sessions_truncated: 3 }, {}, NOW, {}, { oldArch: { n: 12 } }), /Archive 12 finished workers older than 5 days\?[\s\S]*data-arch-old-yes[\s\S]*data-arch-old-cancel/);
});

test('"See older" toggles: every UI flag the click handler flips is handed to listHtml by claudeListUi', () => {
  const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../web/assets/app.js'), 'utf8');
  const ui = app.match(/function claudeListUi\(\) \{\s*return \{([^}]*)\}/)[1];
  for (const k of ['edit', 'older', 'agentsPanel', 'agentsOpen']) assert.match(ui, new RegExp(`\\b${k}: CL\\.ui\\.${k}\\b`), `claudeListUi drops ${k}`);
  assert.match(app, /ui: \{ edit: false, older: false, agentsPanel: false, agentsOpen: \{\} \}/);
});

test('homeVerdict: a session fault clears once the session is archived, handed over or superseded by a healthy one', () => {
  const f = { id: 'a', status: 'fault', role: 'manager', runner: 'ct105', project: 'p', created_at: 1 };
  const R = { id: 'ct105', online: true };
  assert.deepEqual(homeVerdict({ runners: [R], sessions: [f] }), ['bad', '1 billing-guard fault']);
  assert.equal(homeVerdict({ runners: [R], sessions: [{ ...f, archived: 1 }] }), null);
  assert.equal(homeVerdict({ runners: [R], sessions: [{ ...f, rotated_to: 'x' }] }), null);
  assert.equal(homeVerdict({ runners: [R], sessions: [f, { ...f, id: 'b', status: 'idle', created_at: 2 }] }), null);
  assert.deepEqual(homeVerdict({ runners: [R], sessions: [f, { ...f, id: 'b', status: 'idle', created_at: 0 }] }), ['bad', '1 billing-guard fault']);
});

test('an offline manager says "PC asleep" when casa can wake it, "Runner offline" when not', () => {
  const m = { id: 'm', runner: 'homepc', project: 'Game Design', machine: 'HOMEPC', title: 'Game Design', status: 'idle', role: 'manager', mode: 'default' };
  const run = (extra) => ({ runners: [{ id: 'homepc', name: 'Home PC', online: false, ...extra }] });
  const asleepHead = sessionHeadHtml(m, run({ wake: { state: null, ready: true } }), false);
  assert.match(asleepHead, /PC asleep/);
  assert.match(asleepHead, /wakes it/);
  assert.doesNotMatch(asleepHead, /Runner offline/);
  const deadHead = sessionHeadHtml(m, run({}), false);
  assert.match(deadHead, /Runner offline/);
  assert.doesNotMatch(deadHead, /PC asleep/);
  const awake = offlineKind(run({ wake: { state: 'failed', error: 'x did not wake: it IS awake: its casa runner is not running' } }).runners[0]);
  assert.equal(awake.kind, 'notrunning');
  assert.equal(offlineKind(null).kind, 'offline');
  assert.match(badge('idle', false, run({ wake: { state: 'waiting' } }).runners[0]), /PC asleep/);
});

test('Projects: a plain chat card is headed by its project; a title set by hand stays', async () => {
  const { listHtml } = await import('../web/assets/claude-view.js');
  const NOW = 1e12;
  const chat = (id, title, extra = {}) => ({ id, title, project: 'Car Rental', runner: 'ct105', role: null, status: 'idle', created_at: 1, last_activity: NOW - 1000, archived: 0, parent_id: null, ...extra });
  const html = (...sessions) => listHtml({ runners: [{ id: 'ct105', online: true }], sessions, needs: [] }, {}, NOW);
  assert.match(html(chat('a', 'Read the docs')), /<span class="pname"><b>Car Rental<\/b><\/span>/);
  assert.match(html(chat('a', 'My name', { title_custom: 1 })), /<b>My name<\/b>/);
  assert.match(html(chat('a', 'Read the docs'), chat('b', 'Fix the map')), /<b>Car Rental<\/b><s>· Fix the map<\/s>/);
});
