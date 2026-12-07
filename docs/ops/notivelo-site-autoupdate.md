# notivelo-site (CT115) auto-update — what exists

Nothing was added on 2026-12-07; the mechanism already existed.

- Compose: `/opt/notivelo-site/docker-compose.yml`, service `site`, image
  `ghcr.io/devswartz/notivelo-site:prod`, container `notivelo-site`, port 3102.
  Only mount: `./downloads:/srv/downloads:ro`. No `.env`. Pull needs no extra auth (public pull works).
- Updater: `notivelo-site-update.timer` (every 15 min, +/-60s) runs
  `/usr/local/sbin/notivelo-site-update.sh` under flock: compose pull, recreate if the
  image id changed, wait for healthy + HTTP 200, roll back and hold on failure
  (`.update-state/`). Details: `/opt/notivelo-site/OPERATIONS.md`.
- Downloads: `notivelo-downloads.timer` (hourly) runs `sync-downloads.sh`.
- Sister containers: `noteapp-update@{prod,staging}.timer` every 5 min, running
  `compose pull && up -d && image prune` under one shared flock (`/run/noteapp-update.lock`).
  No rollback there. No watchtower anywhere; no cron updater (cron only does DB backups).

2026-12-07: release site-v1.0.1 (image created 14:06Z) was deployed by running the
updater script by hand: 300cc9fc… (2026-11-16) -> 88798ae0…. Backup of compose:
`docker-compose.yml.bak-20261207`.

2026-12-07 (CT115, noteapp, approved via the Notivelo manager): the noteapp
update timers moved from every 5 min to every 1 min (`OnUnitActiveSec=1min`,
`RandomizedDelaySec=5s`), per NoteApp `deploy/README.md` "Interval" on
`ci/fast-release`. The shared template `/etc/systemd/system/noteapp-update@.timer`
was replaced with the repo copy (no drop-in involved). Backup of the old unit:
`/etc/systemd/system/noteapp-update@.timer.bak-20261207`. Restarted
`noteapp-update@staging.timer` and `noteapp-update@prod.timer`; notivelo-site and
notivelo-downloads timers untouched. Rollback: copy the `.bak-20261207` back over
the template, `systemctl daemon-reload`, restart both timers.
