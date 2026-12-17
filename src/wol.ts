/*
 * casa's OWN Wake-on-LAN path (ClaudeHub's relay "casa"): the server sends
 * the magic packet itself, so a sleeping machine can be woken while every
 * runner on the LAN (ct105) is down. The same packet and targets as the
 * runner's op `wake` (runner/src/wake.mjs): 6 x 0xFF then the MAC 16 times,
 * UDP to the subnet broadcast, 255.255.255.255 and the machine's own address,
 * ports 9 and 7.
 *
 * What actually leaves CT117 (tested 2026-12-17 with a fake MAC, tcpdump on
 * CT117): casa runs in Docker on a bridge network, so its two BROADCASTS stop
 * at the bridge (Linux does not forward directed broadcasts); only the
 * UNICAST to the machine's address is NATed out onto the LAN, and only while
 * CT117 can resolve that address by ARP (a sleeping NIC with ARP offload
 * answers; a stale or moved address does not). So "sent" here means the
 * kernel took it, never that it reached the PC: ClaudeHub calls it
 * unverified and still tries the runner relays. docs/ops/wake-homepc.md says
 * how to make the broadcast leave too (host networking or bc_forwarding).
 *
 * The TCP probe beside it (is the machine's OS up?) works fine through the
 * NAT, so casa can tell asleep from awake-without-runner on its own.
 */
import dgram from 'node:dgram';
import { createConnection, type Socket } from 'node:net';

export const WAKE_PORTS = [9, 7] as const;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export const magicPacket = (mac: string): Buffer => {
  const m = String(mac ?? '').replace(/[:-]/g, '');
  if (!/^[0-9a-fA-F]{12}$/.test(m)) throw new Error('the MAC must be 12 hex digits');
  const b = Buffer.from(m, 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => b)]);
};

/** The targets in send order: broadcast, 255.255.255.255, then the machine's own address. */
export function wakeTargets(a: { broadcast: string; ip?: string }): string[] {
  const list = [a.broadcast, '255.255.255.255', a.ip ?? ''].filter((x) => x && IPV4.test(x));
  return [...new Set(list)];
}

type UdpLike = Pick<dgram.Socket, 'bind' | 'setBroadcast' | 'send' | 'close' | 'once'>;

/**
 * Send the packet from this process. Resolves with what the kernel accepted;
 * rejects only when nothing was (each failure named). `socket` is for tests.
 */
export async function sendWakeDirect(a: { mac: string; broadcast: string; ip?: string }, o: { socket?: () => UdpLike } = {}): Promise<{ sent: { to: string; port: number }[]; failed: string[] }> {
  const packet = magicPacket(a.mac);
  const targets = wakeTargets(a);
  if (!targets.length) throw new Error('no IPv4 address to send to');
  const sock = (o.socket ?? (() => dgram.createSocket('udp4')))();
  const sent: { to: string; port: number }[] = [];
  const failed: string[] = [];
  try {
    await new Promise<void>((res, rej) => { sock.once('error', rej); sock.bind(0, () => { try { sock.setBroadcast(true); res(); } catch (e) { rej(e); } }); });
    for (const to of targets) for (const port of WAKE_PORTS) {
      try {
        await new Promise<void>((res, rej) => sock.send(packet, port, to, (e) => (e ? rej(e) : res())));
        sent.push({ to, port });
      } catch (e) { failed.push(`${to}:${port} ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`); }
    }
  } finally { try { sock.close(); } catch { /* already closed */ } }
  if (!sent.length) throw new Error(`the kernel refused every send (${failed.join('; ')})`);
  return { sent, failed };
}

/** The same ports and rule as the runner's op probe: a port that accepts or refuses needs the OS. */
export const PROBE_PORTS = [3389, 445, 135, 5357, 22] as const;

export async function probeDirect(ip: string, o: { timeoutMs?: number; connect?: (port: number, host: string) => Socket } = {}): Promise<{ up: boolean; open: number[]; refused: number[] }> {
  if (!IPV4.test(ip)) throw new Error('ip must be an IPv4 address');
  const ms = o.timeoutMs ?? 1500;
  const connect = o.connect ?? ((port, host) => createConnection({ port, host }));
  const one = (port: number) => new Promise<'open' | 'refused' | 'silent'>((done) => {
    const s = connect(port, ip);
    const end = (r: 'open' | 'refused' | 'silent') => { clearTimeout(t); try { s.destroy(); } catch { /* gone */ } done(r); };
    const t = setTimeout(() => end('silent'), ms);
    s.once('connect', () => end('open'));
    s.once('error', (e: NodeJS.ErrnoException) => end(e.code === 'ECONNREFUSED' ? 'refused' : 'silent'));
  });
  const res = await Promise.all(PROBE_PORTS.map(async (p) => [p, await one(p)] as const));
  const open = res.filter(([, r]) => r === 'open').map(([p]) => p);
  const refused = res.filter(([, r]) => r === 'refused').map(([p]) => p);
  return { up: open.length + refused.length > 0, open, refused };
}
