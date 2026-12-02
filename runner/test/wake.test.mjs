/*
 * Wake-on-LAN op (src/wake.mjs, op `wake`, feature wake1). A FAKE dgram
 * socket records every send; nothing here touches the network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Runner, RUNNER_FEATURES } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { WAKE_PORTS, magicPacket, parseMac, sendWake } from '../src/wake.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const MAC = '08B4D2EC4F28';

function fakeSocket({ failSend = false } = {}) {
  const s = new EventEmitter();
  s.sends = []; s.closed = false; s.broadcast = false;
  s.bind = (_p, cb) => cb();
  s.setBroadcast = (v) => { s.broadcast = v; };
  s.send = (buf, port, host, cb) => { s.sends.push({ buf, port, host }); cb(failSend ? new Error('ENETUNREACH') : null); };
  s.close = () => { s.closed = true; };
  return s;
}

test('the magic packet is 6 x FF then the MAC 16 times', () => {
  const p = magicPacket('08:b4:d2:ec:4f:28');
  assert.equal(p.length, 102);
  assert.deepEqual([...p.subarray(0, 6)], Array(6).fill(255));
  for (let i = 0; i < 16; i++) assert.equal(p.subarray(6 + i * 6, 12 + i * 6).toString('hex'), '08b4d2ec4f28');
});

test('sendWake: broadcast, 255.255.255.255 and the directed IP, ports 9 and 7; says what it sent', async () => {
  const sock = fakeSocket();
  const r = await sendWake({ mac: MAC, broadcast: '192.168.12.255', ip: '192.168.12.179' }, { socket: () => sock });
  assert.equal(sock.broadcast, true);
  assert.equal(sock.closed, true);
  assert.deepEqual(WAKE_PORTS, [9, 7]);
  assert.deepEqual(sock.sends.map((x) => `${x.host}:${x.port}`), [
    '192.168.12.255:9', '192.168.12.255:7', '255.255.255.255:9', '255.255.255.255:7', '192.168.12.179:9', '192.168.12.179:7']);
  assert.ok(sock.sends.every((x) => x.buf.equals(magicPacket(MAC))));
  assert.equal(r.mac, '08:b4:d2:ec:4f:28');
  assert.equal(r.bytes, 102);
  assert.equal(r.sent.length, 6);
});

test('sendWake refuses a bad MAC or address before opening a socket', async () => {
  let opened = 0;
  const o = { socket: () => { opened++; return fakeSocket(); } };
  for (const bad of [
    { mac: '08B4D2EC4F2', broadcast: '192.168.12.255' }, { mac: '08B4D2EC4F2G', broadcast: '192.168.12.255' }, { mac: '', broadcast: '192.168.12.255' },
    { mac: MAC, broadcast: '192.168.12.256' }, { mac: MAC, broadcast: 'example.com' }, { mac: MAC, broadcast: '192.168.12.255; rm -rf /' },
    { mac: MAC }, { mac: MAC, broadcast: '192.168.12.255', ip: 'nope' },
  ]) await assert.rejects(sendWake(bad, o), /wake:/);
  assert.equal(opened, 0);
  assert.throws(() => parseMac('zz'), /12 hex/);
});

test('sendWake closes the socket and reports a send failure', async () => {
  const sock = fakeSocket({ failSend: true });
  await assert.rejects(sendWake({ mac: MAC, broadcast: '192.168.12.255' }, { socket: () => sock }), /ENETUNREACH/);
  assert.equal(sock.closed, true);
});

test('the runner advertises wake1 and answers op wake with what was sent; a refusal is an error reply', async () => {
  assert.ok(RUNNER_FEATURES.includes('wake1'));
  const sent = [];
  const link = Object.assign(new EventEmitter(), { sent: [], send(f) { this.sent.push(f); }, sendDurable(f) { this.sent.push(f); } });
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    projects: [{ name: 'proj', path: '/tmp' }],
  }));
  const r = new Runner({ config, sdk: fakeSdk({ script: [] }), z: fakeZ, link, readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: '/tmp' },
    wake: async (a) => { sent.push(a); return sendWake(a, { socket: () => fakeSocket() }); } });
  assert.ok(r.hello().features.includes('wake1'));
  assert.equal((await r.handle('wake', { mac: MAC, broadcast: '192.168.12.255', ip: '192.168.12.179' })).sent.length, 6);
  assert.deepEqual(sent[0], { mac: MAC, broadcast: '192.168.12.255', ip: '192.168.12.179' });
  await assert.rejects(r.handle('wake', { mac: 'bad', broadcast: '192.168.12.255' }), /12 hex/);
});
