/*
 * Saving to the Library from an agent on any runner (src/library-agent.ts,
 * runner/src/library-save.mjs; docs/library.md "Saving from an agent").
 *
 * Asserted: only a valid runner bearer reaches the routes (404 otherwise);
 * only a TEAM session that belongs to that runner may save; saved_by is
 * composed by casa; size / meta / replaces / share_days are refused before a
 * byte moves; parts in order and bounded; the checksum is checked; revisions
 * and share links work; the session preHandler bypass is exact; and the REAL
 * runner client saves a multi-part file end to end over HTTP.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';

const { Library, LIMITS } = await import('../dist/library.js');
const { registerLibraryAgentRoutes, isAgentLibraryPath, savedByFor, PART_BYTES, AGENT_PREFIX } = await import('../dist/library-agent.js');
const { saveToLibrary } = await import('../runner/src/library-save.mjs');

const GOOD = 'Bearer casarun1.ct105.' + 's'.repeat(40);
const OTHER = 'Bearer casarun1.workpc.' + 'w'.repeat(40);
const SESSIONS = {
  'wkr-1111': { runner: 'ct105', role: 'worker', project: 'Casa', title: 'w' },
  'mgr-2222': { runner: 'ct105', role: 'manager', project: 'Garage shelf', title: 'm' },
  'phone-33': { runner: 'ct105', role: null, project: 'Casa', title: 'phone' },
  'wpc-4444': { runner: 'workpc', role: 'worker', project: 'PE', title: 'w' },
};

async function make() {
  const data = mkdtempSync(join(tmpdir(), 'libagent-'));
  const lib = new Library({ dataDir: data, freeBytes: async () => 1e12, convert: async (_i, o) => writeFileSync(o, 'glb') });
  const audit = [];
  const f = Fastify();
  const stop = registerLibraryAgentRoutes(f, {
    library: lib, audit: { log: (e) => audit.push(e) }, publicBase: 'https://home.example',
    runnerFor: (h) => (h === GOOD ? 'ct105' : h === OTHER ? 'workpc' : null),
    session: (sid) => SESSIONS[sid] ?? null,
  });
  f.addHook('onClose', async () => stop());
  return { f, lib, audit, data };
}
const begin = (f, body, auth = GOOD) => f.inject({ method: 'POST', url: AGENT_PREFIX, headers: auth ? { authorization: auth } : {}, payload: body });
const put = (f, id, offset, payload, auth = GOOD) => f.inject({ method: 'PUT', url: `${AGENT_PREFIX}/${id}?offset=${offset}`, headers: { authorization: auth, 'content-type': 'application/octet-stream' }, payload });
const finish = (f, id, sha256, auth = GOOD) => f.inject({ method: 'POST', url: `${AGENT_PREFIX}/${id}/finish`, headers: { authorization: auth }, payload: { sha256 } });
const sha = (b) => createHash('sha256').update(b).digest('hex');

test('preHandler bypass: exactly the agent routes, with their methods', () => {
  const id = 'a'.repeat(32);
  assert.equal(isAgentLibraryPath('POST', AGENT_PREFIX), true);
  assert.equal(isAgentLibraryPath('PUT', `${AGENT_PREFIX}/${id}?offset=0`), true);
  assert.equal(isAgentLibraryPath('POST', `${AGENT_PREFIX}/${id}/finish`), true);
  assert.equal(isAgentLibraryPath('DELETE', `${AGENT_PREFIX}/${id}`), true);
  for (const [m, u] of [['GET', AGENT_PREFIX], ['PUT', AGENT_PREFIX], ['GET', `${AGENT_PREFIX}/${id}`], ['PUT', `${AGENT_PREFIX}/${id}/finish`],
    ['POST', `${AGENT_PREFIX}/../../library`], ['POST', `${AGENT_PREFIX}/${id}x`], ['GET', '/api/v1/library'], ['POST', '/api/v1/library'], ['POST', `${AGENT_PREFIX}/`]]) {
    assert.equal(isAgentLibraryPath(m, u), false, `${m} ${u}`);
  }
});

test('saved_by: role, short id, project, runner; clipped to the Library limit', () => {
  assert.equal(savedByFor(SESSIONS['wkr-1111'], '95711655-aaaa'), 'worker 95711655 · Casa@ct105');
  const long = savedByFor({ runner: 'homepc', role: 'manager', project: 'P'.repeat(200) }, 'abcdefgh');
  assert.ok(long.length <= LIMITS.savedBy && long.endsWith('…@homepc'), long);
});

test('auth: no bearer, a wrong one, or a session that is not this runner\'s team session is refused', async () => {
  const { f, audit } = await make();
  assert.equal((await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', size: 3 }, '')).statusCode, 404);
  assert.equal((await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', size: 3 }, 'Bearer nope')).statusCode, 404);
  const other = await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', size: 3 }, OTHER);
  assert.equal(other.statusCode, 403, 'workpc may not save as a ct105 session');
  const phone = await begin(f, { sid: 'phone-33', filename: 'a.pdf', size: 3 });
  assert.equal(phone.statusCode, 403);
  assert.match(phone.json().reason, /only managers and workers/);
  assert.equal((await begin(f, { sid: 'nobody', filename: 'a.pdf', size: 3 })).statusCode, 403);
  assert.ok(audit.some((a) => a.decision === 'deny' && a.user === 'runner:workpc'));
  // Another runner cannot touch ct105's upload either.
  const ok = (await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', size: 3 })).json();
  assert.equal((await put(f, ok.upload, 0, 'abc', OTHER)).statusCode, 404);
  assert.equal((await finish(f, ok.upload, sha('abc'), OTHER)).statusCode, 404);
  await f.close();
});

test('refused before a byte moves: too big, empty, bad share_days, bad tags, long title, unknown replaces, no filename', async () => {
  const { f } = await make();
  const r = await begin(f, { sid: 'wkr-1111', filename: 'huge.step', size: LIMITS.uploadBytes + 1 });
  assert.equal(r.statusCode, 413);
  assert.match(r.json().reason, new RegExp(`the Library takes up to ${LIMITS.uploadBytes / 1048576} MB per file`));
  for (const [body, re] of [
    [{ size: 0 }, /empty/], [{ size: 3, share_days: 2 }, /share_days must be one of 1, 7, 30/], [{ size: 3, tags: ['<x>'] }, /not valid/],
    [{ size: 3, title: 't'.repeat(201) }, /title is longer/], [{ size: 3, filename: '' }, /filename is required/], [{ size: 'x' }, /size must be/],
  ]) {
    const res = await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', ...body });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.match(res.json().reason, re);
  }
  const rep = await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', size: 3, replaces: 'deadbeef' });
  assert.equal(rep.statusCode, 404);
  await f.close();
});

test('upload: parts in order and bounded; checksum checked; saved with casa\'s saved_by, default project, share link', async () => {
  const { f, lib, audit, data } = await make();
  const b = (await begin(f, { sid: 'mgr-2222', filename: 'plan.pdf', size: 6, title: 'Plan', note: 'first', tags: ['shed'], share_days: 7 })).json();
  assert.equal(b.part_bytes, PART_BYTES);
  assert.equal((await put(f, b.upload, 3, 'def')).statusCode, 409, 'out of order');
  assert.equal((await put(f, b.upload, 0, 'abc')).json().received, 3);
  assert.equal((await finish(f, b.upload, sha('abcdef'))).statusCode, 409, 'incomplete');
  assert.equal((await put(f, b.upload, 3, 'defg')).statusCode, 413, 'more than declared');
  // That broke the upload: it must start again, and finishing drops it.
  assert.equal((await put(f, b.upload, 3, 'def')).statusCode, 409);
  assert.equal((await finish(f, b.upload, sha('abcdef'))).statusCode, 409);
  assert.equal((await finish(f, b.upload, sha('abcdef'))).statusCode, 404, 'gone');

  const b2 = (await begin(f, { sid: 'mgr-2222', filename: 'plan.pdf', size: 6, title: 'Plan', note: 'first', tags: ['shed'], share_days: 7 })).json();
  await put(f, b2.upload, 0, 'abc'); await put(f, b2.upload, 3, 'def');
  const bad = await finish(f, b2.upload, sha('abcxyz'));
  assert.equal(bad.statusCode, 409);
  assert.match(bad.json().reason, /checksum/);

  const b3 = (await begin(f, { sid: 'mgr-2222', filename: 'plan.pdf', size: 6, title: 'Plan', note: 'first', tags: ['shed'], share_days: 7 })).json();
  await put(f, b3.upload, 0, 'abcdef');
  const done = await finish(f, b3.upload, sha('abcdef'));
  assert.equal(done.statusCode, 201);
  const j = done.json();
  assert.equal(j.link, `https://home.example/#library/${j.item_id}`);
  assert.equal(j.project, 'Garage shelf', 'the session\'s casa project by default');
  assert.equal(j.saved_by, 'manager mgr-2222 · Garage shelf@ct105');
  assert.match(j.share.url, /^https:\/\/home\.example\/s\/[A-Za-z0-9_-]{32}$/);
  assert.ok(j.share.expires_at > Date.now() + 6 * 86_400_000);
  const item = lib.detail(j.item_id);
  assert.equal(readFileSync(lib.blobPath(item.revs[0].sha256), 'utf8'), 'abcdef');
  assert.deepEqual([item.revs[0].note, item.revs[0].tags, item.shares.length, item.shares[0].created_by], ['first', ['shed'], 1, 'manager mgr-2222 · Garage shelf@ct105']);
  assert.ok(audit.some((a) => a.user === 'runner:ct105' && a.decision === 'allow' && a.params.id === j.item_id));
  assert.deepEqual(readdirSync(join(data, 'library', 'tmp')), [], 'no temp files left');

  // Same project + title again: a new revision.
  const b4 = (await begin(f, { sid: 'wkr-1111', filename: 'plan2.pdf', size: 2, project: 'Garage shelf', title: 'plan' })).json();
  await put(f, b4.upload, 0, 'v2');
  const r2 = (await finish(f, b4.upload, sha('v2'))).json();
  assert.deepEqual([r2.item_id, r2.rev, r2.created, r2.share], [j.item_id, 2, false, null]);
  // DELETE drops an unfinished one.
  const b5 = (await begin(f, { sid: 'wkr-1111', filename: 'x.pdf', size: 5 })).json();
  await put(f, b5.upload, 0, 'xx');
  assert.equal((await f.inject({ method: 'DELETE', url: `${AGENT_PREFIX}/${b5.upload}`, headers: { authorization: GOOD } })).json().dropped, true);
  assert.deepEqual(readdirSync(join(data, 'library', 'tmp')), []);
  await f.close();
});

test('end to end: the runner\'s save_to_library client streams a multi-part file over HTTP into the Library', async () => {
  const { f, lib } = await make();
  // A smaller part size, so a test-sized file needs several parts: the routes read PART_BYTES, the client obeys part_bytes.
  f.addHook('onSend', async (req, _reply, payload) => {
    if (req.method === 'POST' && req.url === AGENT_PREFIX && typeof payload === 'string' && payload.includes('"part_bytes"')) {
      const j = JSON.parse(payload); j.part_bytes = 64 * 1024; return JSON.stringify(j);
    }
    return payload;
  });
  await f.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${f.server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'libagent-src-'));
  const bytes = randomBytes(200 * 1024 + 17);
  writeFileSync(join(dir, 'bracket.stl'), bytes);
  const r = await saveToLibrary({ base, auth: GOOD, sid: 'wkr-1111', cwd: dir, args: { path: 'bracket.stl', title: 'Wall bracket', note: 'v2: 4 mm wall', tags: ['3dprint'], share_days: 1 } });
  assert.match(r.text, /^Saved to Devon's Library as revision 1 of "Wall bracket" \(project Casa\): https:\/\/home\.example\/#library\/[0-9a-f]{16}/);
  assert.match(r.text, /Open share link .*https:\/\/home\.example\/s\//);
  const it = lib.detail(r.result.item_id);
  assert.equal(it.revs[0].sha256, sha(bytes));
  assert.equal(it.revs[0].saved_by, 'worker wkr-1111 · Casa@ct105');
  // Refusals come back as the reason.
  await assert.rejects(saveToLibrary({ base, auth: GOOD, sid: 'phone-33', cwd: dir, args: { path: 'bracket.stl' } }), /casa refused the save: only managers and workers .*\(HTTP 403\)/);
  await assert.rejects(saveToLibrary({ base, auth: 'Bearer casarun1.ct105.wrong' + 'x'.repeat(40), sid: 'wkr-1111', cwd: dir, args: { path: 'bracket.stl' } }), /does not offer agent saves/);
  await f.close();
});

test('a runner that drops mid-part leaves a broken upload (said so), never one stuck busy', async () => {
  const { f, data } = await make();
  await f.listen({ port: 0, host: '127.0.0.1' });
  const port = f.server.address().port;
  const b = (await begin(f, { sid: 'wkr-1111', filename: 'a.pdf', size: 10 })).json();
  const { request } = await import('node:http');
  await new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, method: 'PUT', path: `${AGENT_PREFIX}/${b.upload}?offset=0`, headers: { authorization: GOOD, 'content-type': 'application/octet-stream', 'content-length': '10' } });
    req.on('error', () => resolve());
    req.write('abc', () => setTimeout(() => { req.destroy(); resolve(); }, 50));
  });
  let r;
  for (let i = 0; i < 50; i++) {
    r = await put(f, b.upload, 0, 'abcdefghij');
    if (r.json().error !== 'busy') break;
    await new Promise((s) => setTimeout(s, 20));
  }
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'broken');
  assert.match(r.json().reason, /closed mid-part|aborted|start again/);
  assert.equal((await finish(f, b.upload, 'x')).statusCode, 409);
  assert.deepEqual(readdirSync(join(data, 'library', 'tmp')), [], 'its temp file is gone');
  await f.close();
});
