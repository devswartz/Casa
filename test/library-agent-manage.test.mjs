/*
 * Viewing, downloading, deleting and sharing Library items from an agent
 * (src/library-agent.ts actions; runner/src/library-save.mjs clients;
 * docs/library.md "Managing the Library from an agent").
 *
 * Asserted: same bearer + team-session gate as saving; exact ids only (no
 * titles/prefixes/wildcards/bulk); list filters and usage; get shows an active
 * share's URL and none for dead ones; the file route streams the right bytes
 * with their checksum; delete reports what went and the bytes freed, revokes
 * shares, and is audited with who/title/project/rev/size; and the REAL runner
 * clients work end to end over HTTP, incl. download_to's overwrite rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';

const { Library } = await import('../dist/library.js');
const { registerLibraryAgentRoutes, isAgentLibraryPath, AGENT_BASE } = await import('../dist/library-agent.js');
const L = await import('../runner/src/library-save.mjs');

const GOOD = 'Bearer casarun1.ct105.' + 's'.repeat(40);
const OTHER = 'Bearer casarun1.workpc.' + 'w'.repeat(40);
const SESSIONS = {
  'wkr-1111': { runner: 'ct105', role: 'worker', project: 'Casa', title: 'w' },
  'phone-33': { runner: 'ct105', role: null, project: 'Casa', title: 'phone' },
  'wpc-4444': { runner: 'workpc', role: 'worker', project: 'PE', title: 'w' },
};
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function make() {
  const data = mkdtempSync(join(tmpdir(), 'libmanage-'));
  const lib = new Library({ dataDir: data, freeBytes: async () => 1e12, convert: async (_i, o) => writeFileSync(o, 'glb') });
  const audit = [];
  const f = Fastify();
  const stop = registerLibraryAgentRoutes(f, {
    library: lib, audit: { log: (e) => audit.push(e) }, publicBase: 'https://home.example',
    runnerFor: (h) => (h === GOOD ? 'ct105' : h === OTHER ? 'workpc' : null),
    session: (sid) => SESSIONS[sid] ?? null,
  });
  f.addHook('onClose', async () => stop());
  await f.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${f.server.address().port}`;
  const put = (filename, bytes, o = {}) => lib.save(Readable.from([bytes]), { filename, project: 'Garage', saved_by: 'test', ...o });
  const ctx = (sid = 'wkr-1111', cwd = data) => ({ base, auth: GOOD, sid, cwd });
  return { f, lib, audit, data, base, put, ctx };
}
const post = (f, action, payload, auth = GOOD) => f.inject({ method: 'POST', url: `${AGENT_BASE}/${action}`, headers: auth ? { authorization: auth } : {}, payload });

test('preHandler bypass: the six action paths, POST only', () => {
  for (const a of ['list', 'get', 'file', 'delete', 'share', 'revoke']) {
    assert.equal(isAgentLibraryPath('POST', `${AGENT_BASE}/${a}`), true, a);
    assert.equal(isAgentLibraryPath('GET', `${AGENT_BASE}/${a}`), false, a);
    assert.equal(isAgentLibraryPath('DELETE', `${AGENT_BASE}/${a}`), false, a);
  }
  for (const u of [`${AGENT_BASE}/wipe`, `${AGENT_BASE}/list/x`, `${AGENT_BASE}/../list`, `${AGENT_BASE}/`, '/api/v1/library/list']) assert.equal(isAgentLibraryPath('POST', u), false, u);
});

test('auth: every action needs the runner bearer and a team session of that runner; denials are audited', async () => {
  const { f, audit, put } = await make();
  const it = (await put('a.pdf', Buffer.from('%PDF-1 a'))).item;
  for (const action of ['list', 'get', 'file', 'delete', 'share', 'revoke']) {
    const body = { sid: 'wkr-1111', id: it.id, token: 'x'.repeat(32), days: 7 };
    assert.equal((await post(f, action, body, '')).statusCode, 404, `${action}: no bearer`);
    assert.equal((await post(f, action, body, 'Bearer nope')).statusCode, 404, `${action}: wrong bearer`);
    assert.equal((await post(f, action, { ...body, sid: 'phone-33' })).statusCode, 403, `${action}: phone session`);
    assert.equal((await post(f, action, { ...body, sid: 'nobody' })).statusCode, 403, `${action}: unknown session`);
    assert.equal((await post(f, action, body, OTHER)).statusCode, 403, `${action}: another runner's bearer with ct105's session`);
  }
  assert.ok(audit.some((a) => a.decision === 'deny'));
  assert.equal((await f.inject({ method: 'POST', url: '/api/v1/library/agent/delete', payload: {} })).statusCode, 404);
  await f.close();
});

test('list: filters (project, query words, type), item fields, usage vs cap, truncation flag', async () => {
  const { f, put } = await make();
  await put('bracket.stl', Buffer.from('solid x'), { title: 'Wall bracket', note: 'v1 for the garage', tags: ['3dprint'] });
  await put('plan.pdf', Buffer.from('%PDF-1 plan'), { title: 'Shelf plan', project: 'House' });
  await put('shot.png', Buffer.from('\x89PNG....'), { title: 'Photo', project: 'House' });
  const all = (await post(f, 'list', { sid: 'wkr-1111' })).json();
  assert.equal(all.found, 3);
  assert.ok(all.usage.used_bytes > 0 && all.usage.limit_bytes > 0);
  const i = all.items.find((x) => x.title === 'Wall bracket');
  for (const k of ['id', 'title', 'project', 'note', 'tags', 'type', 'revisions', 'size', 'saved_by', 'saved_at', 'shared', 'link']) assert.ok(k in i, k);
  assert.equal(i.link, `https://home.example/#library/${i.id}`);
  const t = async (b) => (await post(f, 'list', { sid: 'wkr-1111', ...b })).json().items.map((x) => x.title).sort();
  assert.deepEqual(await t({ project: 'house' }), ['Photo', 'Shelf plan']);
  assert.deepEqual(await t({ query: 'garage 3dprint' }), ['Wall bracket']);
  assert.deepEqual(await t({ query: 'garage nothere' }), []);
  assert.deepEqual(await t({ type: 'pdf' }), ['Shelf plan']);
  assert.deepEqual(await t({ type: 'stl' }), ['Wall bracket']);
  assert.equal((await post(f, 'list', { sid: 'wkr-1111', query: 5 })).statusCode, 400);
  await f.close();
});

test('get: revisions, casa link, active share URL shown, revoked/expired ones without a URL; unknown id 404; loose ids 400', async () => {
  const { f, lib, put } = await make();
  const a = await put('a.pdf', Buffer.from('%PDF-1 one'), { title: 'Doc' });
  await put('a.pdf', Buffer.from('%PDF-1 two!'), { title: 'Doc', note: 'second' });
  const live = lib.share(a.item.id, { days: 7, by: 'x' });
  const dead = lib.share(a.item.id, { days: 1, by: 'x' });
  lib.revoke(dead.token);
  const g = (await post(f, 'get', { sid: 'wkr-1111', id: a.item.id })).json();
  assert.equal(g.revs.length, 2);
  assert.equal(g.revs[0].rev, 2); assert.equal(g.revs[0].note, 'second');
  assert.equal(g.link, `https://home.example/#library/${a.item.id}`);
  const sl = g.shares.find((s) => s.token === live.token);
  assert.equal(sl.active, true); assert.equal(sl.url, `https://home.example/s/${live.token}`);
  const sd = g.shares.find((s) => s.token === dead.token);
  assert.equal(sd.active, false); assert.equal('url' in sd, false);
  assert.equal((await post(f, 'get', { sid: 'wkr-1111', id: 'f'.repeat(16) })).statusCode, 404);
  for (const id of ['Doc', a.item.id.slice(0, 8), '*', '', undefined, 5]) assert.equal((await post(f, 'get', { sid: 'wkr-1111', id })).statusCode, 400, String(id));
  await f.close();
});

test('file: the chosen revision\'s bytes with their checksum; unknown revision 404 and names the choices', async () => {
  const { f, put } = await make();
  const b1 = randomBytes(5000), b2 = randomBytes(7000);
  const a = await put('p.step', b1, { title: 'Part' });
  await put('p.step', b2, { title: 'Part' });
  const r2 = await post(f, 'file', { sid: 'wkr-1111', id: a.item.id });
  assert.equal(r2.statusCode, 200); assert.equal(r2.headers['x-sha256'], sha(b2)); assert.ok(r2.rawPayload.equals(b2));
  const r1 = await post(f, 'file', { sid: 'wkr-1111', id: a.item.id, rev: 1 });
  assert.ok(r1.rawPayload.equals(b1)); assert.equal(r1.headers['x-rev'], '1');
  const bad = await post(f, 'file', { sid: 'wkr-1111', id: a.item.id, rev: 9 });
  assert.equal(bad.statusCode, 404); assert.match(bad.json().reason, /no revision "9".*2, 1/);
  await f.close();
});

test('delete: exact id only; reports what went and bytes freed; shares die; audited with who/title/project/rev/size', async () => {
  const { f, lib, put, audit, data } = await make();
  const big = randomBytes(40_000);
  const a = await put('big.bin', big, { title: 'Big', project: 'Garage' });
  const keep = await put('keep.pdf', Buffer.from('%PDF-1 keep'), { title: 'Keep' });
  const sh = lib.share(a.item.id, { days: 7, by: 'x' });
  for (const body of [{ id: 'Big' }, { id: a.item.id.slice(0, 6) }, { id: '*' }, {}, { ids: [a.item.id] }, { id: a.item.id, project: 'Garage' }, { id: a.item.id, all: true }]) {
    assert.equal((await post(f, 'delete', { sid: 'wkr-1111', ...body })).statusCode, 400, JSON.stringify(body));
  }
  assert.equal((await post(f, 'delete', { sid: 'wkr-1111', id: 'f'.repeat(16) })).statusCode, 404);
  assert.equal(lib.list().length, 2, 'every refusal left everything in place');
  const r = await post(f, 'delete', { sid: 'wkr-1111', id: a.item.id });
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.equal(j.deleted, 'item'); assert.equal(j.title, 'Big'); assert.equal(j.project, 'Garage');
  assert.deepEqual(j.revisions, [1]); assert.equal(j.size, 40_000); assert.ok(j.freed_bytes >= 40_000, `freed ${j.freed_bytes}`);
  assert.equal(j.shares_revoked, 1); assert.equal(j.by, 'worker wkr-1111 · Casa@ct105');
  assert.equal(lib.openShare(sh.token), null, 'the share link no longer opens');
  assert.equal(lib.item(a.item.id), null); assert.ok(lib.item(keep.item.id));
  assert.equal(existsSync(lib.blobPath(sha(big))), false);
  const a1 = audit.find((e) => e.method === 'DELETE /api/v1/library/agent');
  assert.equal(a1.user, 'runner:ct105'); assert.equal(a1.decision, 'allow');
  assert.deepEqual([a1.params.title, a1.params.project, a1.params.revisions, a1.params.size, a1.params.by], ['Big', 'Garage', [1], 40_000, 'worker wkr-1111 · Casa@ct105']);
  assert.equal((await post(f, 'delete', { sid: 'wkr-1111', id: a.item.id })).statusCode, 404, 'a second delete says not found');
  void data;
  await f.close();
});

test('delete one revision: only that file goes; its shares die, other revisions\' stay; the last revision takes the item', async () => {
  const { f, lib, put, audit } = await make();
  const b1 = randomBytes(3000), b2 = randomBytes(4000);
  const a = await put('p.bin', b1, { title: 'P' });
  await put('p.bin', b2, { title: 'P' });
  const d = lib.detail(a.item.id);
  const s1 = lib.share(a.item.id, { rev: d.revs[1].id, days: 7, by: 'x' });
  const s2 = lib.share(a.item.id, { rev: d.revs[0].id, days: 7, by: 'x' });
  const r = (await post(f, 'delete', { sid: 'wkr-1111', id: a.item.id, rev: 1 })).json();
  assert.equal(r.deleted, 'revision'); assert.deepEqual(r.revisions, [1]); assert.equal(r.shares_revoked, 1);
  assert.equal(lib.openShare(s1.token), null); assert.ok(lib.openShare(s2.token));
  assert.equal(existsSync(lib.blobPath(sha(b1))), false); assert.ok(existsSync(lib.blobPath(sha(b2))));
  assert.equal((await post(f, 'delete', { sid: 'wkr-1111', id: a.item.id, rev: 7 })).statusCode, 404);
  const last = (await post(f, 'delete', { sid: 'wkr-1111', id: a.item.id, rev: 2 })).json();
  assert.equal(last.deleted, 'item');
  assert.equal(audit.filter((e) => e.method === 'DELETE /api/v1/library/agent').length, 2);
  await f.close();
});

test('share and revoke: a link per revision with days 1/7/30 only; revoke by exact token', async () => {
  const { f, lib, put } = await make();
  const a = await put('a.pdf', Buffer.from('%PDF-1 a'), { title: 'A' });
  assert.equal((await post(f, 'share', { sid: 'wkr-1111', id: a.item.id, days: 3 })).statusCode, 400);
  assert.equal((await post(f, 'share', { sid: 'wkr-1111', id: a.item.id })).statusCode, 201, 'no days = no expiry, as Devon\'s UI offers');
  const s = (await post(f, 'share', { sid: 'wkr-1111', id: a.item.id, days: 7 })).json();
  assert.match(s.url, /^https:\/\/home\.example\/s\/[A-Za-z0-9_-]{32}$/); assert.ok(lib.openShare(s.token));
  assert.equal((await post(f, 'revoke', { sid: 'wkr-1111', token: 'short' })).statusCode, 400);
  assert.equal((await post(f, 'revoke', { sid: 'wkr-1111', token: 'z'.repeat(32) })).statusCode, 404);
  const v = (await post(f, 'revoke', { sid: 'wkr-1111', token: s.token })).json();
  assert.equal(v.active, false); assert.equal(lib.openShare(s.token), null);
  await f.close();
});

test('end to end: the runner clients list, get, download (overwrite rule), delete, share and revoke over HTTP', async () => {
  const { f, lib, put, ctx, data } = await make();
  const bytes = randomBytes(300 * 1024 + 5);
  const a = await put('bracket.stl', bytes, { title: 'Wall bracket', note: 'v1', tags: ['3dprint'] });
  const c = ctx();
  const l = await L.libraryList({ ...c, args: { query: 'bracket' } });
  assert.match(l.text, new RegExp(`^1 item\\(s\\)\\.\\n- ${a.item.id}  "Wall bracket"  \\[Garage\\]  cad|^1 item\\(s\\)`));
  assert.match(l.text, /Library usage: .* of 4\.00 GB/);
  const dir = mkdtempSync(join(tmpdir(), 'libdl-'));
  const dl = await L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, download_to: 'out/sub/b.stl' } });
  assert.match(dl.text, /Downloaded rev 1 .*sha256 verified\) to .*out\/sub\/b\.stl/);
  assert.ok(readFileSync(join(dir, 'out/sub/b.stl')).equals(bytes));
  assert.deepEqual(readdirSync(join(dir, 'out/sub')), ['b.stl'], 'no temp file left behind');
  // No overwrite by default; the file is untouched.
  writeFileSync(join(dir, 'mine.txt'), 'precious');
  await assert.rejects(L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, download_to: 'mine.txt' } }), /already exists; pass overwrite:true/);
  assert.equal(readFileSync(join(dir, 'mine.txt'), 'utf8'), 'precious');
  await L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, download_to: 'mine.txt', overwrite: true } });
  assert.ok(readFileSync(join(dir, 'mine.txt')).equals(bytes));
  // A symlink at the target is replaced, never written through.
  writeFileSync(join(dir, 'victim.txt'), 'victim');
  symlinkSync(join(dir, 'victim.txt'), join(dir, 'link.txt'));
  await L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, download_to: 'link.txt', overwrite: true } });
  assert.equal(readFileSync(join(dir, 'victim.txt'), 'utf8'), 'victim');
  await assert.rejects(L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, download_to: 'link2/' } }), /not a directory|file path/);
  await assert.rejects(L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, download_to: dir } }), /is a directory/);
  mkdirSync(join(dir, 'd'));
  await assert.rejects(L.libraryGet({ ...c, cwd: dir, args: { id: a.item.id, rev: 5, download_to: 'x.bin' } }), /no revision "5"/);
  assert.equal(existsSync(join(dir, 'x.bin')), false, 'a refused download writes nothing');
  await assert.rejects(L.libraryGet({ ...c, args: { id: 'f'.repeat(16) } }), /no such item \(HTTP 404\)/);
  // Share, see it in get, revoke, delete.
  const sh = await L.libraryShare({ ...c, args: { id: a.item.id, days: 7 } });
  assert.match(sh.text, /^Open share link \(no sign-in, expires 20\d\d-\d\d-\d\d\): https:\/\/home\.example\/s\//);
  await assert.rejects(L.libraryShare({ ...c, args: { id: a.item.id, days: 2 } }), /days must be 1, 7 or 30/);
  const g = await L.libraryGet({ ...c, args: { id: a.item.id } });
  assert.match(g.text, /ACTIVE rev 1, expires .*https:\/\/home\.example\/s\//);
  await L.libraryRevoke({ ...c, args: { token: sh.result.token } });
  assert.match((await L.libraryGet({ ...c, args: { id: a.item.id } })).text, /revoked \(rev 1\)/);
  await assert.rejects(L.libraryDelete({ ...c, args: { id: 'Wall bracket' } }), /not an item id/);
  const del = await L.libraryDelete({ ...c, args: { id: a.item.id } });
  assert.match(del.text, /^Deleted item "Wall bracket" \(project Garage, 1 revision\(s\), 300\.0 KB\)\. Space freed: 300\.0 KB\./);
  assert.match(del.text, /audit log as worker wkr-1111 · Casa@ct105/);
  assert.equal(lib.list().length, 0);
  await assert.rejects(L.libraryDelete({ ...c, args: { id: a.item.id } }), /no such item/);
  await assert.rejects(L.libraryList({ ...ctx('phone-33'), args: {} }), /only managers and workers/);
  await assert.rejects(L.libraryList({ ...c, auth: 'Bearer casarun1.ct105.' + 'q'.repeat(40), args: {} }), /does not offer agent listing/);
  void data;
  await f.close();
});
