import { test } from 'node:test';
import assert from 'node:assert/strict';

/*
 * src/frigate-storage.ts against a fake Frigate. The live test
 * (frigate-images) can only see whatever state CT106 is in today; these pin
 * the judgement itself, including the two ways a broken disk looked healthy
 * on 2026-12-20: an event in progress served from memory, and live frames.
 */
const { probeStorage } = await import('../dist/frigate-storage.js');

const JPEG = { status: 200, type: 'image/jpeg', body: 'x'.repeat(2000) };
const GONE = { status: 404, type: 'application/json', body: '{"success":false,"message":"Live frame not available"}' };

function fakeFrigate(events, snaps, { eventsStatus = 200 } = {}) {
  const asked = [];
  const f = async (url) => {
    const u = new URL(url);
    asked.push(u.pathname);
    if (u.pathname === '/api/events') {
      if (eventsStatus !== 200) return new Response('no', { status: eventsStatus });
      const cam = u.searchParams.get('cameras');
      return Response.json(events.filter((e) => !cam || e.camera === cam));
    }
    const m = u.pathname.match(/^\/api\/events\/([^/]+)\/snapshot\.jpg$/);
    const s = (m && snaps[decodeURIComponent(m[1])]) ?? GONE;
    return new Response(s.body, { status: s.status, headers: { 'content-type': s.type } });
  };
  return { deps: { base: 'http://frigate', fetch: f, now: () => 42 }, asked };
}

const ev = (id, camera, end = 1, has_snapshot = true) => ({ id, camera, end_time: end, has_snapshot });

test('a camera whose newest finished event serves an image is ok', async () => {
  const { deps } = fakeFrigate([ev('a1', 'front')], { a1: JPEG });
  const r = await probeStorage(deps, ['front']);
  assert.equal(r.fault, false);
  assert.deepEqual(r.cameras[0], { camera: 'front', state: 'ok', detail: null, event_id: 'a1' });
});

test('every stored snapshot 404ing is a fault, with Frigate\'s own words in the detail', async () => {
  const { deps } = fakeFrigate([ev('a1', 'front'), ev('a2', 'front')], {});
  const r = await probeStorage(deps, ['front']);
  assert.equal(r.fault, true);
  assert.equal(r.cameras[0].state, 'fault');
  assert.match(r.cameras[0].detail, /Live frame not available/);
  assert.match(r.cameras[0].detail, /media\/frigate/);
});

test('an event in progress proves nothing: Frigate serves it from memory with no disk', async () => {
  const { deps, asked } = fakeFrigate([ev('live', 'back', null), ev('old', 'back')], { live: JPEG });
  const r = await probeStorage(deps, ['back']);
  assert.equal(r.cameras[0].state, 'fault');
  assert.ok(!asked.includes('/api/events/live/snapshot.jpg'), 'the in-progress event was asked for');
});

test('one orphaned event is tolerated when an older one still serves', async () => {
  const { deps } = fakeFrigate([ev('orphan', 'front'), ev('good', 'front')], { good: JPEG });
  const r = await probeStorage(deps, ['front']);
  assert.equal(r.cameras[0].state, 'ok');
  assert.equal(r.cameras[0].event_id, 'good');
});

test('a 200 that is not an image is not a served snapshot', async () => {
  const { deps } = fakeFrigate([ev('a1', 'front')], { a1: { status: 200, type: 'application/json', body: '{}' } });
  assert.equal((await probeStorage(deps, ['front'])).cameras[0].state, 'fault');
});

test('cameras are judged separately: one fault does not hide behind another camera\'s good event', async () => {
  const { deps } = fakeFrigate([ev('f1', 'front'), ev('b1', 'back')], { b1: JPEG });
  const r = await probeStorage(deps, ['front', 'back']);
  assert.equal(r.fault, true);
  assert.deepEqual(r.cameras.map((c) => [c.camera, c.state]), [['front', 'fault'], ['back', 'ok']]);
});

test('nothing to check, or Frigate not listing events, is unknown: not ok, and not a storage fault', async () => {
  const none = await probeStorage(fakeFrigate([ev('n', 'front', 1, false)], {}).deps, ['front']);
  assert.equal(none.cameras[0].state, 'unknown');
  assert.equal(none.fault, false);
  const down = await probeStorage(fakeFrigate([], {}, { eventsStatus: 500 }).deps, ['front']);
  assert.equal(down.cameras[0].state, 'unknown');
  assert.match(down.cameras[0].detail, /500/);
});
