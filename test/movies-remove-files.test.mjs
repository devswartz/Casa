/*
 * Removing a downloaded YouTube video, down to the file. casa never unlinks
 * anything itself: Jellyfin does, with a server credential that could delete
 * the whole library. So here a stand-in Jellyfin on 127.0.0.1 really deletes
 * from a throwaway media root, and what is checked is what is left on disk.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import Fastify from 'fastify';
import { Media, mediaConfigFromEnv } from '../dist/movies.js';
import { registerMoviesRoutes } from '../dist/movies-routes.js';
import { tmpDir } from './tmp.mjs';

const DEVON = 'a'.repeat(32), VIDA = 'b'.repeat(32);
const open = [];
after(async () => { for (const c of open) await c(); });

/** A media root with one video per shelf, a Jellyfin that serves it, and casa in front. */
async function house() {
  const root = tmpDir('casa-media-');
  const files = {
    clip: 'youtube/Chan/clip.webm', next: 'youtube/Chan/next.webm', vida: 'youtube-vida/V/hers.webm',
    film: 'movies/Film (2001)/film.mkv', near: 'youtube-other/x.webm',
  };
  for (const rel of Object.values(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), rel);
  }
  writeFileSync(join(root, 'youtube/Chan/clip.info.json'), '{}');
  const items = new Map();
  const add = (path, over = {}) => {
    const Id = String(items.size + 1).padStart(32, '0');
    items.set(Id, { Id, Name: basename(path), Type: 'Video', CanDelete: true, Path: path, ...over });
    return Id;
  };
  const deletes = [];
  const jf = createServer((q, s) => {
    const u = new URL(q.url, 'http://x');
    const it = items.get(u.pathname.split('/')[2]);
    const say = (code, body = '') => { s.writeHead(code); s.end(body); };
    const viewer = u.searchParams.get('userId');
    if (!it || (viewer && it.only && it.only !== viewer)) return say(404);
    if (q.method === 'GET') return say(200, JSON.stringify(it));
    deletes.push(it.Path);
    try {
      unlinkSync(it.Path); // resolves `..`, as the real one does
      const stem = it.Path.replace(/\.[^.]+$/, '');
      if (existsSync(`${stem}.info.json`)) unlinkSync(`${stem}.info.json`);
      items.delete(it.Id);
      return say(204);
    } catch (e) { return say(500, `Error deleting ${it.Path}: ${e.code}`); }
  });
  await new Promise((r) => jf.listen(0, '127.0.0.1', r));
  const media = new Media(mediaConfigFromEnv({
    CASA_JELLYFIN_URL: `http://127.0.0.1:${jf.address().port}`, CASA_JELLYFIN_TOKEN: 'k',
    CASA_MEDIA_PEOPLE: `devon:${DEVON},vida:${VIDA}`, CASA_SIGNING_SECRET: 's',
    CASA_MEDIA_YOUTUBE_ROOTS: `${root}/youtube,${root}/youtube-vida`,
  }));
  const a = Fastify();
  const audited = [];
  registerMoviesRoutes(a, {
    media, audit: { log: (e) => audited.push(e) }, signingSecret: 's',
    gate: (req) => ({ sub: 's', user: req.headers['x-user'] ?? 'devon', role: req.headers['x-role'] ?? 'member', device: null }),
  });
  open.push(async () => { await a.close(); jf.closeAllConnections(); await new Promise((r) => jf.close(r)); });
  const del = async (id, headers = {}) => {
    const r = await a.inject({ method: 'DELETE', url: `/api/v1/movies/items/${id}`, headers });
    return { status: r.statusCode, body: r.json() };
  };
  const onDisk = () => Object.keys(files).filter((k) => existsSync(join(root, files[k])));
  return { root, files, add, del, deletes, audited, onDisk, media, at: (k) => join(root, files[k]) };
}
const ALL = ['clip', 'next', 'vida', 'film', 'near'];

test('the video and its sidecar go; everything else in the media root stays', async () => {
  const h = await house();
  const id = h.add(h.at('clip'));
  const r = await h.del(id);
  assert.deepEqual([r.status, r.body], [200, { ok: true, id, name: 'clip.webm' }]);
  assert.deepEqual(h.onDisk(), ALL.filter((k) => k !== 'clip'));
  assert.deepEqual(readdirSync(join(h.root, 'youtube/Chan')), ['next.webm']);
  assert.equal(h.audited.at(-1).decision, 'allow');
  assert.equal((await h.del(id)).status, 404, 'a second tap is told it is gone');
});

test('a path that climbs out of the YouTube folder is refused and its file survives', async () => {
  const h = await house();
  for (const path of [
    `${h.root}/youtube/../movies/Film (2001)/film.mkv`,
    `${h.root}/youtube/Chan/../../movies/Film (2001)/film.mkv`,
    `${h.root}/youtube/./../movies/Film (2001)/film.mkv`,
    `${h.root}/youtube-vida/../youtube-other/x.webm`,
  ]) {
    const id = h.add(path);
    assert.equal((await h.media.itemDetail('devon', id)).removable, false, `the page must not offer it: ${path}`);
    const r = await h.del(id);
    assert.equal(r.status, 403, path);
    assert.match(r.body.reason, /Only downloaded YouTube videos/);
    assert.equal(h.audited.at(-1).decision, 'deny');
  }
  assert.deepEqual([h.deletes, h.onDisk()], [[], ALL]);
});

test('a film, a look-alike folder and the YouTube folder itself are refused and stay', async () => {
  const h = await house();
  for (const id of [
    h.add(h.at('film'), { Type: 'Movie' }), h.add(h.at('film')), h.add(h.at('near')),
    h.add(`${h.root}/youtube`), h.add(`${h.root}/youtube/`), h.add(`${h.root}/youtube/Chan`, { Type: 'Folder' }),
    h.add(h.at('clip'), { CanDelete: false }),
  ]) assert.equal((await h.del(id)).status, 403);
  assert.deepEqual([h.deletes, h.onDisk()], [[], ALL]);
});

test("a guest, and someone else's hidden shelf, delete nothing", async () => {
  const h = await house();
  assert.equal((await h.del(h.add(h.at('clip')), { 'x-role': 'guest' })).status, 403);
  const hers = h.add(h.at('vida'), { only: VIDA });
  assert.equal((await h.del(hers)).status, 404);
  assert.deepEqual([h.deletes, h.onDisk()], [[], ALL]);
  assert.equal((await h.del(hers, { 'x-user': 'vida' })).status, 200);
  assert.deepEqual(h.onDisk(), ALL.filter((k) => k !== 'vida'));
});

test('a file Jellyfin could not delete is an error with the reason, not "removed"', async () => {
  const h = await house();
  // A directory where the file should be: unlink fails whoever runs the tests.
  unlinkSync(h.at('next'));
  mkdirSync(h.at('next'));
  const r = await h.del(h.add(h.at('next')));
  assert.equal(r.status, 502);
  assert.equal(r.body.ok, undefined);
  assert.match(r.body.reason, /Error deleting .*next\.webm: E(ISDIR|PERM)/);
  assert.ok(existsSync(h.at('next')));
  assert.match(JSON.stringify(h.audited.at(-1)), /Error deleting/, 'the audit log has the failure too');
  rmdirSync(h.at('next'));
});
