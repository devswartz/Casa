# account-sim

Deterministic simulator for choosing which Claude account a session runs on
(design: `docs/account-balancing.md`). Node only, no dependencies, touches
nothing outside this folder.

```
node tools/account-sim/run.mjs                 # every scenario x policy, 6 seeds (~4.5 min on CT105)
node tools/account-sim/run.mjs --only mixed    # one scenario
node tools/account-sim/run.mjs --seeds 2 --no-sensitivity   # quick look
node --test tools/account-sim/test/*.test.mjs  # invariants
node tools/account-sim/profile.mjs hourly.csv --since 2026-11-18 --state state.json   # demand profile + forecast
```

- `sim.mjs`: engine (1-minute steps, 5-hour windows that start on first use,
  fixed weekly resets, limits enforced every minute, switch cost).
- `policies.mjs`: `most-room` (today), `waterfill`, `pace`, `balanced`,
  `balanced+fc`, `balanced+fc+move`, plus `paceOf` / `globalPace`.
- `scenarios.mjs`: calibrated accounts and the bursty, profile-shaped workloads.
- `profile.mjs`: hour-of-week demand profile with shrinkage, and the forecast
  until each account's reset. The CSV it reads is exported read-only from
  casa.db (query in the file header); no usage data is committed here.
