/**
 * Is this request coming from inside the house?
 *
 * Only used to decide how many bytes a live camera stream may spend: on the
 * LAN they are free, off it they come out of a 22.1 Mbit/s upload. Never used
 * for authorisation — being on the LAN grants nothing here, and `trustProxy`
 * means `req.ip` is a client-supplied `x-forwarded-for` as far as trust goes.
 *
 * RFC1918 and loopback only. Tailscale's 100.64/10 is deliberately NOT
 * included: a Tailscale client is remote, and its traffic leaves the house
 * through the same upload as everything else.
 */
export function onLan(ip: string | undefined): boolean {
  if (!ip) return false;
  const a = ip.replace(/^::ffff:/i, '');
  if (a === '::1' || a === 'localhost') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return false;
  const [o1, o2] = [Number(m[1]), Number(m[2])];
  if (o1 === 127) return true;
  if (o1 === 10) return true;
  if (o1 === 192 && o2 === 168) return true;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  return false;
}
