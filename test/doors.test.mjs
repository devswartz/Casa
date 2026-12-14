/*
 * The Home tab's door lock card works both ways: it shows what each lock
 * reports, locks in one tap, unlocks only after an in-page confirmation, and
 * says plainly when a lock did not do what was asked (never optimistic).
 * Part 1 is pure (web/assets/doors.js); part 2 drives real headless Chromium
 * on a phone and a desktop viewport against a mocked API (skipped, visibly,
 * when playwright or a browser is not on this machine).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { doorFacts, settle, resultText } from '../web/assets/doors.js';

test('doorFacts: every HA lock state has words and only the moves that make sense', () => {
  assert.deepEqual([doorFacts('locked').canLock, doorFacts('locked').canUnlock], [false, true]);
  assert.deepEqual([doorFacts('unlocked').canLock, doorFacts('unlocked').canUnlock], [true, false]);
  assert.equal(doorFacts('jammed').tone, 'bad');
  assert.ok(doorFacts('jammed').canLock && doorFacts('jammed').canUnlock, 'a jammed bolt may be retried either way');
  for (const s of ['unavailable', 'locking', 'unlocking', 'weird', undefined]) {
    const f = doorFacts(s);
    assert.ok(!f.canLock && !f.canUnlock, `${s}: no buttons`);
  }
  assert.equal(doorFacts('unavailable').word, 'Offline');
});

test('settle: success only when the lock REPORTS the state; jam ends early; timeout is a failure', async () => {
  const sleep = async () => {};
  let n = 0;
  assert.deepEqual(await settle(() => (++n < 3 ? 'unlocking' : 'unlocked'), 'unlocked', { sleep }), { ok: true, state: 'unlocked' });
  const j = await settle(() => 'jammed', 'locked', { sleep });
  assert.deepEqual([j.ok, j.why], [false, 'jammed']);
  const t = await settle(() => 'locked', 'unlocked', { sleep, timeout: 900, every: 300 });
  assert.deepEqual([t.ok, t.why, t.state], [false, 'timeout', 'locked']);
});

test('resultText: plain sentences', () => {
  assert.equal(resultText('Front Door', 'unlock', { ok: true }), 'Front Door is unlocked.');
  assert.match(resultText('Front Door', 'lock', { ok: false, why: 'jammed' }), /jammed/);
  assert.match(resultText('Front Door', 'unlock', { ok: false, why: 'timeout', state: 'locked' }), /still locked after 15 s/);
});

let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
const HAVE = pw && existsSync(pw.chromium.executablePath());
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

async function boot(mode) {
  // mode: 'ok' unlocks/locks as asked; 'stuck' answers 200 but the lock never moves; 'down' answers 502.
  const states = { 'lock.front_door': 'locked', 'lock.back_door': 'unlocked' };
  const calls = [];
  const socks = new Set();
  const push = (id) => { for (const w of socks) w.send(JSON.stringify({ type: 'state', state: { entity_id: id, state: states[id], attributes: {} } })); };
  const ent = (id, name) => ({ entity_id: id, name, domain: 'lock', state: states[id], attributes: {}, icon: 'lock' });
  const srv = createServer((q, s) => {
    const u = q.url.split('?')[0];
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', surfaces: [] });
    if (u === '/api/v1/rooms') return j({ rooms: [{ area: 'Doors', area_id: 'doors', name: 'Doors', entities: [
      ent('lock.front_door', 'Front Door'), ent('lock.back_door', 'Back Door')] }] });
    if (u === '/api/v1/action' && q.method === 'POST') {
      let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
        const a = JSON.parse(b); calls.push(a);
        if (mode === 'down') return j({ ok: false }, 502);
        if (mode === 'ok') { states[a.entity_id] = a.service === 'unlock' ? 'unlocked' : 'locked'; push(a.entity_id); }
        j({ ok: true });
      });
      return;
    }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const attach = (page) => page.routeWebSocket(/\/api\/v1\/stream/, (ws) => {
    socks.add(ws);
    ws.send(JSON.stringify({ type: 'snapshot', states: Object.entries(states).map(([entity_id, state]) => ({ entity_id, state, attributes: {} })) }));
  });
  return { attach, srv, calls, states, url: `http://localhost:${srv.address().port}/#home` };
}

for (const [label, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1400, height: 900 }]]) {
  test(`real click (${label}): lock one door, unlock only after confirmation, failures are said plainly`,
    { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
      const browser = await pw.chromium.launch();
      const t = await boot('ok');
      try {
        const page = await browser.newPage({ viewport });
        await t.attach(page);
        await page.goto(t.url);
        await page.waitForSelector('[data-act="lock"]');
        assert.match(await page.locator('[data-act="lock"]').innerText(), /Unlocked/);   // the back door is unlocked
        await page.locator('[data-act="lock"]').click();
        await page.waitForSelector('#pick:not([hidden]) li.door');
        const rows = await page.locator('#pick li.door').allInnerTexts();
        assert.match(rows[0], /Front Door[\s\S]*Locked/);
        assert.match(rows[1], /Back Door[\s\S]*Unlocked/);
        // Front door is locked: Unlock offers a sheet, and Cancel sends nothing.
        await page.locator('[data-door="lock.front_door"][data-do="unlock"]').click();
        assert.equal(await page.locator('#sheet-title').innerText(), 'Unlock Front Door?');
        await page.locator('#sheet-no').click();
        assert.equal(t.calls.length, 0, 'nothing sent before the confirmation');
        // Again, confirmed.
        await page.locator('[data-act="lock"]').click();
        await page.locator('[data-door="lock.front_door"][data-do="unlock"]').click();
        assert.equal(t.calls.length, 0);
        await page.locator('#sheet-yes').click();
        await page.waitForFunction(() => /Front Door is unlocked\./.test(document.querySelector('.banner')?.textContent || ''), null, { timeout: 5000 });
        assert.deepEqual(t.calls.map((c) => [c.entity_id, c.service]), [['lock.front_door', 'unlock']]);
        // Locking needs no confirmation.
        await page.locator('[data-act="lock"]').click();
        await page.locator('[data-door="lock.back_door"][data-do="lock"]').click();
        // The click only starts the request; wait for the server to have seen it.
        for (let i = 0; i < 100 && t.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(t.calls.at(-1) && [t.calls.at(-1).entity_id, t.calls.at(-1).service], ['lock.back_door', 'lock']);
        assert.equal(await page.locator('#sheet').isHidden(), true, 'locking is not behind a sheet');
      } finally { await browser.close(); t.srv.close(); }
    });
}

test('real click: HA down is an error, not success; a lock that never moves is reported after the wait', { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const down = await boot('down');
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await down.attach(page);
    await page.goto(down.url);
    await page.waitForSelector('[data-act="lock"]');
    // Wait for the stream snapshot AND the home re-render it schedules (120 ms
    // debounce): a re-render rebuilds #view-home and would wipe the banner, so
    // clicking before it settles made this flaky under load.
    await page.waitForFunction(() => /Unlocked/.test(document.querySelector('[data-act="lock"]')?.textContent || ''));
    await page.waitForTimeout(400);
    await page.locator('[data-act="lock"]').click();
    await page.locator('[data-door="lock.back_door"][data-do="lock"]').click();
    await page.waitForFunction(() => /did not work/.test(document.querySelector('.banner')?.textContent || ''), null, { timeout: 5000 });
    assert.match(await page.locator('.banner').innerText(), /did not work.*unchanged/i);
    assert.doesNotMatch(await page.locator('.banner').innerText(), /is locked/);
  } finally { await browser.close(); down.srv.close(); }
  const stuck = await boot('stuck');
  const b2 = await pw.chromium.launch();
  try {
    const page = await b2.newPage({ viewport: { width: 390, height: 844 } });
    await page.clock?.install?.();
    await stuck.attach(page);
    await page.goto(stuck.url);
    await page.waitForSelector('[data-act="lock"]');
    await page.waitForFunction(() => /Unlocked/.test(document.querySelector('[data-act="lock"]')?.textContent || ''));
    await page.locator('[data-act="lock"]').click();
    await page.locator('[data-door="lock.back_door"][data-do="lock"]').click();
    for (let i = 0; i < 60; i++) { await page.clock.runFor(500); await page.waitForTimeout(20); }
    await page.waitForFunction(() => /still unlocked after 15 s/.test(document.querySelector('.banner')?.textContent || ''), null, { timeout: 8000 });
  } finally { await b2.close(); stuck.srv.close(); }
});
