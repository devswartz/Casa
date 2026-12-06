# Place alerts: arrived together

Code: `src/place-alerts.ts` (`arrivedWith()`, `TOGETHER_DEFAULTS`, `PlaceAlerts.togetherCheck()`).
Tests: `test/place-alerts.test.mjs` (section "arrived together").

## What Devon asked for (2026-12-06)

When Devon and Vida arrive at a place **together**, neither is notified about
the other's arrival. When one is already there and the other arrives later,
the one at the place is still told, as before. Arrival alerts stay
**immediate**: there is no hold or grace delay.

## The rule

Decided at the instant a person's arrival is confirmed (the normal 3-minute
arrival dwell, unchanged), from the other person's current state. Applies only
to **arrivals** of **people** (members with an HA `person`). Pets are never held
back and never count as a companion. Leave alerts are untouched.

The other person counts as arriving together when either of these holds:

| Case | Condition |
|---|---|
| Crossed in together | The visit machine has them in the **same place**, their visit there began no more than `crossMs` (3 min) before this arrival (or any time after it), and their newest fix is not stale (`maxAgeMs`) and was not implausible |
| Nearby | They are **not** in the place, but their newest fix is ≤ `freshMs` (2 min) old, accuracy ≤ `nearM` (or unknown), and within `nearM` (150 m) of the place's **edge** (distance to centre minus radius) |

Otherwise the alert goes out at once, as before. In particular:

- **Already inside** (in the place since more than `crossMs` before) → sent.
- **Far**, **stale or unknown position**, **paused** → sent. Unknown never
  suppresses anything ("never act on bad data").

When an arrival is suppressed, the partner's own arrival at that place is
remembered as "together" for `rememberMs` (10 min), so it is suppressed too
when it is confirmed shortly after (the case where the partner was parked
outside). The memory is consumed by that one arrival.

Constants (`TOGETHER_DEFAULTS`): `nearM 150`, `freshMs 2 min`, `crossMs 3 min`,
`rememberMs 10 min`. `PlaceAlerts` accepts `together` in its deps to override.

## Order of the gates

Step (dwell) → judge (stale / implausible / duplicate) → **arrived together**
→ recipients (permission, per-viewer toggles, quiet hours) → delivery. Only an
arrival that would otherwise be sent is checked, so a stale backlog can never
create a suppression. A suppressed arrival still sets the per-event cooldown,
like a sent one.

## Visible, not silent

Each suppression is logged (`place-alerts: devon arrive Home not sent (arrived
together with vida, nearby)`), counted in `counts.together` (in
`/api/v1/health` → `place_alerts`), and kept in `recent` with verdict
`together`. If reading the companion's state throws, the check logs
`arrived-together check FAILED` and the alert is **sent**.

## Restart

Nothing is held, so nothing can be lost. The 10-minute partner memory is
in-process only: after a restart the partner's later arrival is decided by
the rules above alone, which fails toward **sending** (a test pins this). The
"crossed in" rule needs no memory and keeps working across a restart.

## Open questions

- 150 m / 2 min / 3 min are first guesses. A phone that goes quiet in the car
  can leave the companion's newest fix older than 2 min; then the alert is
  sent (safe direction). Widen `freshMs` if Devon still gets "Vida arrived"
  while they were together.
- Other arrival-ish pushes (Fun "homecoming" cheer is decoration on the same
  push; Drive summary "made it to Work"; Smart alerts "about N min from Home")
  are separate features and are **not** covered by this rule.
