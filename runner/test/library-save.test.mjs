/*
 * save_to_library (src/library-save.mjs): the runner reads a file on its own
 * machine and uploads it to casa's agent Library routes in streamed parts,
 * with the runner's link credential. A real local HTTP server plays casa.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { httpBase, saveToLibrary, SAVE_DAYS } from '../src/library-save.mjs';
import { Team } from '../src/team.mjs';
import { fakeSdk, fakeZ } from './fake-sdk.mjs';

const AUTH = 'Bearer casarun1.ct105.' + 'x'.repeat(40);

/** A fake casa: records every request; `opts` shapes its answers. */
async function fakeCasa(opts = {}) {
  const seen = [];
  const parts = [];
  let hash = createHash('sha256');
  let received = 0;
  const srv = createServer((req, res) => {
    const chunks = [];
    let peak = 0;
    req.on('data', (c) => { chunks.push(c); peak = Math.max(peak, c.length); });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization, json: req.headers['content-type'] === 'application/json' ? JSON.parse(String(body)) : null, len: body.length });
      const send = (code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (opts.oldCasa) return send(404, { error: 'not_found' });
      if (req.method === 'POST' && url.pathname === '/api/v1/library/agent/uploads') {
        if (opts.refuse) return send(opts.refuse.status, opts.refuse.body);
        return send(201, { upload: 'a'.repeat(32), part_bytes: opts.part ?? 1000, limit_bytes: 200 * 1048576 });
      }
      if (req.method === 'PUT') {
        if (opts.failPartAt !== undefined && Number(url.searchParams.get('offset')) === opts.failPartAt) return send(409, { error: 'bad_offset', reason: 'expected the part at offset 0' });
        parts.push({ offset: Number(url.searchParams.get('offset')), len: body.length });
        hash.update(body); received += body.length;
        return send(200, { received });
      }
      if (req.method === 'DELETE') return send(200, { dropped: true });
      if (url.pathname.endsWith('/finish')) {
        const j = JSON.parse(String(body));
        if (j.sha256 !== hash.digest('hex')) return send(409, { error: 'changed', reason: 'checksum mismatch' });
        return send(201, { item_id: 'i1', rev_id: 'r1', rev: 1, title: 'Bracket', project: 'Garage', created: true, link: 'https://home.example/#library/i1',
          preview: opts.previewFailed ? { status: 'failed', error: 'bad STEP' } : null,
          share: opts.share ? { url: 'https://home.example/s/TOKEN', expires_at: Date.UTC(2026, 11, 12) } : null });
      }
      send(500, { error: 'unexpected' });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, seen, parts, close: () => new Promise((r) => srv.close(r)) };
}

const dir = mkdtempSync(join(tmpdir(), 'libsave-'));
const DATA = randomBytes(2500);
writeFileSync(join(dir, 'bracket.step'), DATA);
writeFileSync(join(dir, 'empty.pdf'), '');

test('httpBase: the link\'s own host over https (or http for ws)', () => {
  assert.equal(httpBase('wss://home.devswartz.com/api/v1/claude/runner'), 'https://home.devswartz.com');
  assert.equal(httpBase('ws://127.0.0.1:3200/api/v1/claude/runner'), 'http://127.0.0.1:3200');
  assert.deepEqual([...SAVE_DAYS], [1, 7, 30]);
});

test('save: begin, the file in streamed parts (in order, each <= part_bytes), finish with its sha256; link and share returned', async () => {
  const c = await fakeCasa({ part: 1000, share: true });
  try {
    const r = await saveToLibrary({ base: c.base, auth: AUTH, sid: 'sid-1', cwd: dir, args: { path: 'bracket.step', project: 'Garage', title: 'Bracket', note: 'v2', tags: ['print'], share_days: 7 } });
    assert.match(r.text, /revision 1 of "Bracket" \(project Garage\): https:\/\/home\.example\/#library\/i1/);
    assert.match(r.text, /Open share link .*expires 2026-12-12.*: https:\/\/home\.example\/s\/TOKEN/);
    assert.ok(c.seen.every((s) => s.auth === AUTH), 'every request carries the runner credential');
    const begin = c.seen[0];
    assert.deepEqual(begin.json, { sid: 'sid-1', filename: 'bracket.step', size: 2500, project: 'Garage', title: 'Bracket', note: 'v2', tags: ['print'], share_days: 7 });
    assert.deepEqual(c.parts, [{ offset: 0, len: 1000 }, { offset: 1000, len: 1000 }, { offset: 2000, len: 500 }]);
    assert.equal(c.seen.at(-1).path, `/api/v1/library/agent/uploads/${'a'.repeat(32)}/finish`);
  } finally { await c.close(); }
});

test('save: no project/title sent when not given (casa defaults to the session\'s project); preview failure is said', async () => {
  const c = await fakeCasa({ part: 4096, previewFailed: true });
  try {
    const r = await saveToLibrary({ base: c.base, auth: AUTH, sid: 's', cwd: '/nowhere', args: { path: join(dir, 'bracket.step') } });
    assert.deepEqual(c.seen[0].json, { sid: 's', filename: 'bracket.step', size: 2500 });
    assert.equal(c.parts.length, 1);
    assert.match(r.text, /PREVIEW FAILED \(bad STEP\)/);
  } finally { await c.close(); }
});

test('save fails visibly: missing file, a directory, an empty file, bad share_days (nothing sent)', async () => {
  const c = await fakeCasa();
  try {
    const go = (args) => saveToLibrary({ base: c.base, auth: AUTH, sid: 's', cwd: dir, args });
    await assert.rejects(go({ path: 'nope.step' }), /No such file: .*nope\.step/);
    await assert.rejects(go({ path: '.' }), /Not a file/);
    await assert.rejects(go({ path: 'empty.pdf' }), /empty/);
    await assert.rejects(go({ path: 'bracket.step', share_days: 3 }), /share_days must be 1, 7 or 30/);
    await assert.rejects(go({}), /path is required/);
    assert.equal(c.seen.length, 0);
  } finally { await c.close(); }
});

test('save fails visibly: casa\'s refusal reason (too big), an old casa, a broken part (upload dropped), casa unreachable', async () => {
  let c = await fakeCasa({ refuse: { status: 413, body: { error: 'too_large', reason: 'the file is 612 MB; the Library takes up to 200 MB per file' } } });
  try {
    await assert.rejects(saveToLibrary({ base: c.base, auth: AUTH, sid: 's', cwd: dir, args: { path: 'bracket.step' } }), /casa refused the save: the file is 612 MB.*\(HTTP 413\)/);
  } finally { await c.close(); }
  c = await fakeCasa({ oldCasa: true });
  try {
    await assert.rejects(saveToLibrary({ base: c.base, auth: AUTH, sid: 's', cwd: dir, args: { path: 'bracket.step' } }), /does not offer agent saves/);
  } finally { await c.close(); }
  c = await fakeCasa({ part: 1000, failPartAt: 1000 });
  try {
    await assert.rejects(saveToLibrary({ base: c.base, auth: AUTH, sid: 's', cwd: dir, args: { path: 'bracket.step' } }), /upload failed at byte 1000 of 2500: expected the part/);
    assert.equal(c.seen.at(-1).method, 'DELETE', 'the unfinished upload is dropped');
    assert.ok(!c.seen.some((s) => s.path.endsWith('/finish')));
  } finally { await c.close(); }
  const gone = c.base;   // closed: nothing listens
  await assert.rejects(saveToLibrary({ base: gone, auth: AUTH, sid: 's', cwd: dir, args: { path: 'bracket.step' } }), /upload failed \(could not reach casa\)/);
});

test('team: every manager and worker gets save_to_library (and a prompt line) when the runner can save; none otherwise', async () => {
  const calls = [];
  const mk = (save) => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab', saveToLibrary: save });
  const save = async (n, args) => { calls.push([n.sid, args.path]); if (args.path === 'bad') throw new Error('No such file: /x/bad'); return { text: 'Saved: https://home.example/#library/i1' }; };
  const team = mk(save);
  const mgr = { sid: 'mgr00000', role: 'manager', project: 'Casa', cwd: '/p', depth: 0, parent: null, usage: {}, models: {} };
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(mgr.sid, mgr); team.nodes.set(wkr.sid, wkr);
  for (const n of [mgr, wkr]) {
    const x = team.extrasFor(n.sid);
    assert.ok(x.allowedTools.includes('mcp__casa__save_to_library'), `${n.role} has it`);
    assert.match(x.systemAppend, /mcp__casa__save_to_library/);
    const tool = x.tools.find((t) => t.name === 'save_to_library');
    assert.equal((await tool.handler({ path: 'a.pdf' })).content[0].text, 'Saved: https://home.example/#library/i1');
    const bad = await tool.handler({ path: 'bad' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /^Not saved to the Library: No such file/);
  }
  assert.deepEqual(calls.map((c) => c[0]), ['mgr00000', 'mgr00000', 'wkr00000', 'wkr00000']);
  const plain = mk(null);
  plain.nodes.set(wkr.sid, wkr);
  const x = plain.extrasFor(wkr.sid);
  assert.ok(!x.allowedTools.includes('mcp__casa__save_to_library'));
  assert.doesNotMatch(x.systemAppend, /save_to_library/);
});

test('team: library_list/get/delete/share/revoke_share on every manager and worker when the runner can; errors carry the reason; none otherwise', async () => {
  const calls = [];
  const op = (name) => async (n, args) => {
    calls.push([name, n.sid, args]);
    if (args.id === 'bad') throw new Error('no such item (HTTP 404)');
    return { text: `${name} ok` };
  };
  const libraryOps = { list: op('list'), get: op('get'), delete: op('delete'), share: op('share'), revoke: op('revoke') };
  const mk = (ops) => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab', saveToLibrary: async () => ({ text: 's' }), libraryOps: ops });
  const team = mk(libraryOps);
  const mgr = { sid: 'mgr00000', role: 'manager', project: 'Casa', cwd: '/p', depth: 0, parent: null, usage: {}, models: {} };
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(mgr.sid, mgr); team.nodes.set(wkr.sid, wkr);
  for (const n of [mgr, wkr]) {
    const x = team.extrasFor(n.sid);
    for (const t of ['library_list', 'library_get', 'library_delete', 'library_share', 'library_revoke_share']) assert.ok(x.allowedTools.includes(`mcp__casa__${t}`), `${n.role} has ${t}`);
    assert.match(x.systemAppend, /library_delete/);
    const tool = (name) => x.tools.find((t) => t.name === name);
    assert.equal((await tool('library_list').handler({})).content[0].text, 'list ok');
    assert.equal((await tool('library_get').handler({ id: 'a' })).content[0].text, 'get ok');
    const del = await tool('library_delete').handler({ id: 'bad' });
    assert.equal(del.isError, true);
    assert.equal(del.content[0].text, 'NOT deleted: no such item (HTTP 404)');
    assert.equal((await tool('library_revoke_share').handler({ token: 't' })).content[0].text, 'revoke ok');
  }
  assert.deepEqual(calls.filter((c) => c[0] === 'delete').map((c) => c[1]), ['mgr00000', 'wkr00000'], 'each call carries the calling session');
  const plain = mk(null);
  plain.nodes.set(wkr.sid, wkr);
  const x = plain.extrasFor(wkr.sid);
  assert.ok(!x.allowedTools.some((t) => t.includes('library_')));
  assert.doesNotMatch(x.systemAppend, /library_delete/);
});

test('library clients refuse locally before sending: download_to must be a file path; empty ids; bad days', async () => {
  const sent = [];
  const call = async (...a) => { sent.push(a); return { status: 200, body: {} }; };
  const o = { base: 'http://x', auth: AUTH, sid: 's', cwd: '/tmp', call };
  const L = await import('../src/library-save.mjs');
  await assert.rejects(L.libraryGet({ ...o, args: { id: '' } }), /id is required/);
  await assert.rejects(L.libraryGet({ ...o, args: { id: 'a'.repeat(16), download_to: 'dir/' } }), /file path/);
  await assert.rejects(L.libraryDelete({ ...o, args: {} }), /id is required/);
  await assert.rejects(L.libraryShare({ ...o, args: { id: 'a', days: 5 } }), /days must be 1, 7 or 30/);
  await assert.rejects(L.libraryRevoke({ ...o, args: {} }), /token is required/);
  assert.equal(sent.length, 0);
  assert.equal(L.downloadTarget('/work', 'a/b.txt'), '/work/a/b.txt');
  assert.equal(L.downloadTarget('/work', '/abs/b.txt'), '/abs/b.txt');
  // casa answering 404 with no reason = an old casa, said so.
  const old = async () => ({ status: 404, body: { error: 'not_found' } });
  await assert.rejects(L.libraryDelete({ ...o, call: old, args: { id: 'a'.repeat(16) } }), /casa does not offer agent deleting/);
});
