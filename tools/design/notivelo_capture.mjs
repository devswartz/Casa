/**
 * Captures the Notivelo detail payload for the design loop, from a live
 * Prometheus, without a casa session:
 *
 *   CASA_PROMETHEUS_URL=http://<prometheus>:9090 node tools/design/notivelo_capture.mjs out.json [--real-names]
 *
 * By default every person's name is replaced with an invented one before
 * writing, so a capture can be rendered or shared without carrying real users
 * of the app. `--real-names` keeps them; such a file never goes in the repo.
 * The summary it prints is counts only.
 */
import { writeFileSync } from 'node:fs';
import { appDetail } from '../../dist/apps.js';

const out = process.argv[2];
if (!out) { console.error('usage: notivelo_capture.mjs out.json [--real-names]'); process.exit(2); }
const d = await appDetail('notivelo');
const v = d.notivelo;
if (!process.argv.includes('--real-names') && v.users.people) {
  const names = ['Avery', 'Blake', 'Casey', 'Devin', 'Emery', 'Finley', 'Gray', 'Harper', 'Indy', 'Jules'];
  v.users.people = v.users.people.map((p, i) => ({ ...p, name: names[i % names.length] }));
}
writeFileSync(out, JSON.stringify(d, null, 2));
const u = v.users;
console.log(JSON.stringify({
  users: u.error ? { error: u.error } : {
    basis: u.basis, seenNote: u.seenNote ?? null, active: u.active, total: u.total, signups: u.signups, people: u.people.length,
    withHistory: u.people.filter((p) => p.days && p.days.some((n) => n > 0)).length,
    heatTotal: u.heat ? u.heat.flat().reduce((a, b) => a + b, 0) : null,
    historyError: u.historyError ?? null, historySince: u.historySince ?? null,
  },
  uptime: v.uptime.error ? { error: v.uptime.error } : {
    up: v.uptime.up, local: v.uptime.local, windows: v.uptime.windows,
    stripDays: v.uptime.strip.filter((s) => s.pct != null).length, lastOutage: v.uptime.lastOutage,
    outages: v.uptime.outages.length + v.uptime.outagesMore, listed: v.uptime.outages.length,
    blips: v.uptime.blips, since: v.uptime.outagesSince, causeError: v.uptime.outageCauseError ?? null,
    causes: v.uptime.outages.reduce((a, o) => ({ ...a, [o.cause]: (a[o.cause] ?? 0) + 1 }), {}),
  },
  capacity: v.capacity.error ? { error: v.capacity.error }
    : v.capacity.meters.map((m) => `${m.label} ${m.value} (${Math.round(m.pct)}%) ${m.sub}`),
  faults: v.faults, open: v.open,
}, null, 1));
