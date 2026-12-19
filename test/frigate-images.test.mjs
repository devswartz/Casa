import { test } from 'node:test';
import assert from 'node:assert/strict';

/*
 * Frigate's still-image routes, and the one parameter that has to be spelled
 * right.
 *
 * Frigate 0.18 renamed the resize parameter from `h` to `height`, and ignores
 * the old name without complaint: `snapshot.jpg?h=480` answers 200 with the
 * full 2560x1440 frame. casa kept sending `h` from 2026-11-13 (the 0.18.2
 * container) until 2026-11-29, which made one screen of the clip list 42 MB
 * of JPEG — 860 KB a frame at the back door, 1.9 MB at the front. Nothing
 * failed, no log said anything, and every server-side number looked healthy,
 * because the whole cost was flushing those bytes to a phone.
 *
 * So the assertions here are on BYTES, with the full-size frame fetched in
 * the same breath as the control: a resize test that only checks a status
 * code is the exact test that would have passed throughout.
 */

process.env.CASA_FRIGATE_URL ??= 'http://192.168.12.192:5000';
const { frigate } = await import('../dist/upstreams.js');

test('the resize parameter is spelled `height`, on every still-image route', () => {
  for (const url of [frigate.eventSnapshotUrl('1795996313.958787-6teytw'),
                     frigate.eventSnapshotUrl('1795996313.958787-6teytw', 240),
                     frigate.snapshotUrl('back_door'),
                     frigate.snapshotUrl('back_door', 480)]) {
    const q = new URL(url).searchParams;
    assert.ok(q.has('height'), `${url} does not ask for a height`);
    assert.ok(!q.has('h'), `${url} uses the 0.17 spelling, which 0.18 ignores`);
  }
});

test('the clip-list thumbnail asks for a small frame and a lower quality', () => {
  const q = new URL(frigate.eventSnapshotUrl('x', 240)).searchParams;
  assert.equal(q.get('height'), '240');
  assert.equal(q.get('quality'), '70');
});

/*
 * The live half. Frigate is on the LAN, so this is reachable from CT105 and
 * CT117 but not from a CI runner; it announces the skip loudly rather than
 * passing quietly, because "found nothing" reading as "all good" is how the
 * original bug survived two weeks.
 */
const reachable = await fetch(`${process.env.CASA_FRIGATE_URL}/api/version`, {
  signal: AbortSignal.timeout(2000),
}).then((r) => r.ok).catch(() => false);

test('a thumbnail is two orders of magnitude smaller than the frame it came from',
  { skip: reachable ? false : `Frigate unreachable at ${process.env.CASA_FRIGATE_URL} — THE BYTE ASSERTIONS DID NOT RUN` },
  async () => {
    const events = await (await fetch(`${process.env.CASA_FRIGATE_URL}/api/events?limit=20`)).json();
    assert.ok(events.length, 'no events to measure: cannot tell a small thumbnail from an empty one');

    // A non-image answer is Frigate failing to serve the frame, not a size to
    // compare: say what it answered, so the failure names the real fault
    // (2026-12-19: a USB re-enumeration left CT106's /media/frigate on a dead
    // mount, every stored snapshot answered 404 "Live frame not available"
    // in 54 B, and the old message blamed the control).
    const fetchFrame = async (url) => {
      const r = await fetch(url);
      const body = Buffer.from(await r.arrayBuffer());
      const type = r.headers.get('content-type') ?? '';
      return { ok: r.ok && type.startsWith('image/'), size: body.byteLength,
               said: `${r.status} ${type} ${body.subarray(0, 200).toString()}` };
    };
    // One event per camera: the two cameras differ by 2x in frame size, and
    // the front door is the one that produced the 1.9 MB frames.
    //
    // The newest event Frigate can actually SERVE, not merely the newest: an
    // event in progress when Frigate (or its disk) stops is closed on restart
    // with has_snapshot still true and no file behind it, and answers 404
    // forever (2026-12-19, front_door 1797696920.481801-z1j4n9). One such
    // orphan is not a resize regression and must not block every deploy; a
    // camera with NO servable event among its own 10 newest still fails, so a storage
    // fault stays loud. Skipped events are printed, not hidden.
    const perCamera = new Map();
    const unservable = new Map();
    const cameras = [...new Set(events.map((e) => e.camera))];
    const recent = async (camera) => (await (await fetch(
      `${process.env.CASA_FRIGATE_URL}/api/events?camera=${encodeURIComponent(camera)}&limit=10`)).json());
    for (const camera of cameras) for (const e of await recent(camera)) {
      if (perCamera.has(e.camera)) continue;
      const full = await fetchFrame(`${process.env.CASA_FRIGATE_URL}/api/events/${e.id}/snapshot.jpg`);
      if (full.ok) perCamera.set(e.camera, { id: e.id, full: full.size });
      else {
        console.log(`      ${e.camera}: skipped event ${e.id}, Frigate answered ${full.said}`);
        unservable.set(e.camera, `${e.id}: ${full.said}`);
      }
    }
    for (const [camera, last] of unservable) {
      assert.ok(perCamera.has(camera),
        `${camera}: Frigate served no event snapshot at all (last: ${last})` +
        ' (a Frigate/storage fault, not a resize regression: check /media/frigate on CT106)');
    }

    for (const [camera, { id, full }] of perCamera) {
      const t = await fetchFrame(frigate.eventSnapshotUrl(id, 240));
      assert.ok(t.ok, `${camera}: Frigate served the full frame of ${id} but not its thumbnail: ${t.said}`);
      const thumb = t.size;
      // The positive control: the same frame, unresized. If `height` ever
      // stops working again, this is the number the thumbnail becomes
      // (`full`, fetched above while choosing the event).

      assert.ok(full > 300_000, `${camera}: the unresized frame is only ${full} B — control is not a control`);
      assert.ok(thumb < 60_000, `${camera}: thumbnail is ${thumb} B, so the resize is being ignored again`);
      assert.ok(full / thumb > 10, `${camera}: thumbnail is only ${(full / thumb).toFixed(1)}x smaller than the frame`);
      console.log(`      ${camera}: thumbnail ${(thumb / 1024).toFixed(0)} KB vs ${(full / 1024).toFixed(0)} KB unresized`);
    }
  });

/*
 * The live stream's height default, which the server decides and not the page.
 *
 * MJPEG has no inter-frame compression: measured on back_door in 5 s samples,
 * the Frigate default and `height=360` are both 1.7 Mbit/s, 540 is 3.2 and 720
 * is 4.7 — and `quality` changes nothing at all on this route (720 at 55, 70
 * and unset were 4.72, 4.70, 4.68). 4.7 Mbit/s is 21% of the house's
 * 22.1 Mbit/s upload, so 720p is for viewers who are not paying for it.
 */
const { onLan } = await import('../dist/net.js');

test('the house is on the LAN and the rest of the world is not', () => {
  for (const ip of ['192.168.12.5', '192.168.12.151', '10.0.0.4', '172.16.3.9',
                    '172.31.255.254', '127.0.0.1', '::1', '::ffff:192.168.12.5']) {
    assert.equal(onLan(ip), true, `${ip} should count as the LAN`);
  }
  for (const ip of ['71.94.120.113', '8.8.8.8', '172.15.0.1', '172.32.0.1',
                    '192.169.0.1', '193.168.0.1', undefined, '', 'not-an-ip']) {
    assert.equal(onLan(ip), false, `${ip} should NOT count as the LAN`);
  }
});

test('Tailscale is remote: its traffic leaves through the same upload', () => {
  // 100.64/10 is CGNAT space, not RFC1918. A phone on Tailscale is away from
  // home even though the address looks private-ish.
  for (const ip of ['100.64.0.1', '100.100.100.100', '100.127.255.254']) {
    assert.equal(onLan(ip), false, `${ip} is Tailscale, which is not the LAN`);
  }
  // …but 100.x outside that /10 is ordinary public space, also not the LAN.
  assert.equal(onLan('100.200.0.1'), false);
});
