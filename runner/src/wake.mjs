/**
 * Wake-on-LAN (op `wake`, feature `wake1`): casa runs in Docker on another
 * box and cannot reach the LAN's broadcast domain, so an always-on runner on
 * the LAN sends the magic packet for it. Node's dgram only; nothing is
 * shelled out, and nothing but a validated MAC and IPv4 addresses is used.
 *
 * A magic packet is 6 x 0xFF then the MAC 16 times, sent as UDP to the
 * subnet broadcast, 255.255.255.255 and the machine's own address, on ports
 * 9 and 7 (the combination live-tested to wake a Windows PC from S3 sleep).
 */
import dgram from 'node:dgram';

export const WAKE_PORTS = Object.freeze([9, 7]);
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function parseMac(mac) {
  const s = String(mac ?? '').replace(/[:-]/g, '');
  if (!/^[0-9a-fA-F]{12}$/.test(s)) throw new Error('wake: the MAC must be 12 hex digits');
  return Buffer.from(s, 'hex');
}

export const magicPacket = (mac) => Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => parseMac(mac))]);

/**
 * @param {{mac: string, broadcast: string, ip?: string}} a
 * @param {{socket?: () => import('node:dgram').Socket}} [o]  a socket factory (tests)
 * @returns {Promise<{mac: string, bytes: number, sent: {to: string, port: number}[]}>}
 */
export async function sendWake(a, o = {}) {
  const mac = parseMac(a?.mac);
  const targets = [];
  for (const [k, v] of [['broadcast', a?.broadcast], ['ip', a?.ip]]) {
    if (v == null || v === '') { if (k === 'broadcast') throw new Error('wake: a broadcast address is required'); continue; }
    if (!IPV4.test(String(v))) throw new Error(`wake: ${k} must be an IPv4 address`);
    targets.push(String(v));
  }
  const all = [...new Set([targets[0], '255.255.255.255', ...targets.slice(1)])];
  const packet = magicPacket(a.mac);
  const sock = (o.socket ?? (() => dgram.createSocket('udp4')))();
  try {
    await new Promise((res, rej) => { sock.once('error', rej); sock.bind(0, () => { try { sock.setBroadcast(true); res(); } catch (e) { rej(e); } }); });
    const sent = [];
    for (const to of all) for (const port of WAKE_PORTS) {
      await new Promise((res, rej) => sock.send(packet, port, to, (e) => (e ? rej(e) : res())));
      sent.push({ to, port });
    }
    return { mac: mac.toString('hex').match(/../g).join(':'), bytes: packet.length, sent };
  } finally { try { sock.close(); } catch { /* already closed */ } }
}
