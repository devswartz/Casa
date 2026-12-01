/*
 * Hand off, the page's half: the sheet's targets and warning, the progress
 * card (only its latest state is drawn), the document view, the Archived
 * filter and bulk-archive rows. Pure rendering; synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archivedHtml, handoffCardHtml, handoffDocHtml, handoffSheetHtml, handoffTarget, movedHtml, selectBarHtml, targetsOf } from '../web/assets/handoff-view.js';
import { sessionSheetHtml } from '../web/assets/session-sheet.js';
import { FILTERS, handoffable, listHtml, logHtml, md, sessionHeadHtml, extHeadHtml } from '../web/assets/claude-view.js';

const R = (id, o = {}) => ({ id, account: 'personal', machine: id.toUpperCase(), online: true, features: ['team1', 'handoff1'], projects: [{ name: 'home', path: '/h' }, { name: 'app', path: '/h/app' }], models: [], ...o });
const OV = { runners: [R('lab'), R('work', { account: 'work', projects: [{ name: 'repo', path: 'C:\\r' }] }), R('old', { features: ['team1'] })], sessions: [] };
const SRC = { kind: 'casa', id: 'a1', runner: 'lab', project: 'home', title: 'T' };

test('sheet: the three targets, only machines that speak handoff1, and the request body for each', () => {
  const t = targetsOf(OV, SRC);
  assert.deepEqual([t.home.id, t.otherProjects.map((p) => p.name), t.otherMachines.map((r) => r.id)], ['lab', ['app'], ['work']]);
  const html = handoffSheetHtml({ ov: OV, src: SRC });
  assert.match(html, /Same project, fresh context/);
  assert.match(html, /Another project/);
  assert.match(html, /Another machine or account/);
  assert.match(html, /value="same" checked/);
  assert.deepEqual(handoffTarget({ kind: 'same' }, SRC, OV), { runner: 'lab', project: 'home' });
  assert.deepEqual(handoffTarget({ kind: 'project', project: 'app' }, SRC, OV), { runner: 'lab', project: 'app' });
  assert.deepEqual(handoffTarget({ kind: 'machine', runner: 'work' }, SRC, OV), { runner: 'work', project: 'repo' });
  // A manager: same project only, and why.
  const m = handoffSheetHtml({ ov: OV, src: { ...SRC, manager: true } });
  assert.doesNotMatch(m, /Another project/);
  assert.match(m, /its team lives here/);
});

test('sheet: another account is named; local-only work is a visible warning with Commit & push first (casa sessions only)', () => {
  const check = { warnings: ['2 uncommitted files on LAB (a, b)'], other_account: true };
  const html = handoffSheetHtml({ ov: OV, src: SRC, form: { kind: 'machine', runner: 'work' }, check });
  assert.match(html, /the <b>work<\/b> account/);
  assert.match(html, /Work that exists only on LAB/);
  assert.match(html, /2 uncommitted files on LAB/);
  assert.match(html, /name="commit_push"/);
  const term = handoffSheetHtml({ ov: OV, src: { ...SRC, kind: 'terminal' }, form: { kind: 'machine', runner: 'work' }, check });
  assert.doesNotMatch(term, /name="commit_push"/);
  assert.match(term, /push it from the terminal first/);
  assert.match(handoffSheetHtml({ ov: OV, src: SRC, form: { kind: 'machine' }, check: { warnings: [] } }), /Clean and pushed/);
  assert.match(handoffSheetHtml({ ov: OV, src: SRC, form: { kind: 'machine' }, check: { loading: true } }), /Checking/);
});

const steps = (states) => ['Quiesce', 'Write the handoff', 'Self-check', 'Store it', 'Archive the old session', 'Start the new session'].map((label, i) => ({ key: String(i), label, state: states[i] ?? 'todo', detail: null }));

test('progress card: six steps; only the LATEST event of a hand off is drawn; done links the new session and the document', () => {
  const ev = (seq, state, st) => ({ seq, e: { k: 'handoff', hid: 7, state, steps: steps(st), target: { machine: 'LAB', project: 'home' }, new_id: 'n1' } });
  const html = logHtml([ev(1, 'running', ['run']), ev(2, 'running', ['ok', 'run']), ev(3, 'done', ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'])]);
  assert.equal((html.match(/class="hcard /g) || []).length, 1);
  assert.match(html, /Handed off/);
  assert.equal((html.match(/<li class="ok">/g) || []).length, 6);
  assert.match(html, /href="#claude\/n1"/);
  assert.match(html, /href="#claude\/handoff\/7"/);
  const bad = handoffCardHtml({ hid: 8, state: 'refused', steps: steps(['ok', 'fail']), why: 'refused: shaped like a secret', target: {} });
  assert.match(bad, /Hand off refused/);
  assert.match(bad, /shaped like a secret/);
  assert.doesNotMatch(bad, /Open the new session/);
  // A "continued from" note carries a link to the document.
  assert.match(logHtml([{ seq: 1, e: { k: 'note', text: 'Continued from “T”', link: 'o1', doc: 7 } }]), /data-hdoc="7"/);
});

test('document view: provenance as a header, the body as markdown, the saved path', () => {
  const d = { id: 7, state: 'started', requested_at: Date.now(), source: { kind: 'casa', id: 'o1', title: 'Old', in_casa: true }, target: { machine: 'LAB', project: 'home' }, new_id: 'n1',
    doc: '> casa hand off · x\n> ⚠ 1 commit not pushed\n\n# Work\n## Goal and status\nShip it.', doc_path: '/home/agent/handoffs/old-2026-12-01-n1.md', warnings: ['1 commit not pushed'] };
  const html = handoffDocHtml(d, md);
  assert.match(html, /<dt>From<\/dt><dd><a href="#claude\/o1"/);
  assert.match(html, /\/home\/agent\/handoffs\/old-2026-12-01-n1\.md/);
  assert.match(html, /<h4>Goal and status<\/h4>/);
  assert.doesNotMatch(html, /casa hand off · x/, 'provenance lines are the header, not the body');
  assert.match(html, /⚠ 1 commit not pushed/);
});

test('Archived: a filter; moved sessions link where they went; terminal ones can come back; bulk-archive rows are checkboxes', () => {
  assert.deepEqual(FILTERS.map(([k]) => k), ['all', 'casa', 'archived']);
  const a = { sessions: [{ id: 's1', title: 'Old work', project: 'home', moved_to: 'n1', moved_title: 'Old work' }], terminal: [{ runner: 'lab', tid: 't1', title: 'tmux junk', archived_at: 1 }, { runner: 'lab', tid: 't2', title: 'moved', moved_to: 'n2', archived_at: 1 }] };
  const html = archivedHtml(a);
  assert.match(html, /moved to <a href="#claude\/n1"/);
  assert.match(html, /data-unarchive="lab\/t1"/);
  assert.doesNotMatch(html, /data-unarchive="lab\/t2"/, 'a handed-off transcript lives on in its new session');
  assert.match(archivedHtml({ sessions: [], terminal: [] }), /Nothing archived/);
  const ov = { runners: [R('lab')], sessions: [] };
  const ext = { lab: { sessions: [{ id: 't3', title: 'quiet', cwd: '/h', last: Date.now() - 600_000 }, { id: 't4', title: 'busy', cwd: '/h', last: Date.now(), live: true }], older: true } };
  const list = listHtml(ov, ext, Date.now(), {}, { select: new Set(['lab/t3']), selectBar: selectBarHtml(1) });
  assert.match(list, /data-sel="lab\/t3" checked/);
  assert.match(list, /data-sel="lab\/t4" disabled/, 'a live one cannot be picked');
  assert.match(list, /Archive 1/);
  assert.match(list, /data-older="lab"/, 'older sessions are reachable');
  assert.match(listHtml(ov, ext, Date.now(), {}, {}), /data-select/);
  assert.match(listHtml(ov, ext, Date.now(), {}, { filter: 'archived', archived: '<i>ARCH</i>' }), /<i>ARCH<\/i>/);
});

test('Hand off is offered on casa sessions (not workers, writers or moved ones), and on quiet terminal sessions', () => {
  const s = { id: 'x', runner: 'lab', project: 'home', title: 't', status: 'idle', mode: 'default', kind: 'session' };
  assert.match(sessionSheetHtml({ s, ov: OV, online: true }), /data-handoff/);
  assert.doesNotMatch(sessionHeadHtml(s, OV, true), /data-handoff/, 'the header is slim: Hand off lives in the sheet');
  for (const bad of [{ parent_id: 'm' }, { kind: 'handoff_writer' }, { moved_to: 'n' }, { status: 'fault' }]) assert.equal(handoffable({ ...s, ...bad }), false);
  const ext = (runner, state) => sessionSheetHtml({ ov: OV, ext: { runner, state, item: { title: 'x' } } });
  assert.match(ext('lab', 'resumable'), /data-ext-handoff[\s\S]*data-ext-archive/);
  assert.doesNotMatch(ext('lab', 'live'), /data-ext-handoff/);
  assert.doesNotMatch(ext('old', 'resumable'), /data-ext-handoff/, 'an old runner cannot');
  assert.match(movedHtml({ moved_to: 'n1' }, 'New'), /Continue in <a href="#claude\/n1"/);
});
