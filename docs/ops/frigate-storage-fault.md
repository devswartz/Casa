# Frigate storage fault: live cameras fine, saved snapshots 404

**Seen 2026-12-19 and 2026-12-20 04:16 (CST).** The USB DAS on the Proxmox
host re-enumerated (`device offline error, dev sda…`, drives came back as new
`sd*` names). The host remounted `/mnt/disks/1tb` on the new device, but
CT106's bind mount `mp0: /mnt/disks/1tb/frigate-recordings,mp=/media/frigate`
stayed pinned to the **old, shut-down superblock**:

```
# inside CT106
/proc/self/mountinfo: … /media/frigate … ext4 /dev/sde1 rw,shutdown
ls /media/frigate  ->  Input/output error
```

What that looks like from outside:

- `/api/config`, `latest.jpg`, the live MJPEG: all 200. Detection keeps
  logging events.
- Every **ended** event's `snapshot.jpg`: `404 {"success":false,"message":"Live frame not available"}` (54 B).
- Events **in progress** still serve (from memory), so one camera can look fine.
- Frigate logs `Too many unprocessed recording segments in cache … discarding`:
  **continuous recording has stopped** (2026-12-20: last segment 04:16:16).

## Fix (needs Devon's OK)

Re-bind the mount by restarting the container: `pct reboot 106` on the host
(check `/mnt/disks/1tb` is healthy on the host first: `ls`, `df`). Never
`mount -a`.

## How casa shows it (src/frigate-storage.ts)

For each camera casa asks Frigate for the newest few **ended** events with a
snapshot and fetches a tiny frame. `ok` if any serves; `fault` if none does;
`unknown` if there is nothing to check or Frigate will not list events.
Cached 2 minutes.

- `GET /api/v1/cameras`: each camera carries `storage: {state, detail, event_id}`.
- `GET /api/v1/health`: `frigate_storage: {fault, cameras: […]}`.
- `test/frigate-images.test.mjs`: a camera in `fault` is a **skipped** subtest
  whose reason names the fault (it is a storage problem, not a resize
  regression, and must not block unrelated deploys). Read the skip lines.

The Cameras page (`web/assets/cameras-view.js`) does not yet render
`storage.detail`; until it does, the fault is visible in the API and test
output only.

## Resolved 2026-12-20 08:43 CST

Devon approved `pct reboot 106`. Afterwards `/media/frigate` was bound to
`/dev/sdg1 rw` and writable, new segments appeared for both cameras within a
minute, old event snapshots served again (200, ~1.2-1.4 MB), and
`test/frigate-images` ran its byte assertions for real (0 skipped). The 11.5 h
of recordings from 04:16 to 08:43 are lost.

The host already has `frigate-das-guard.sh` (CT106 hookscript, checks only at
container start), `99-das-usb-tune.rules`, and the enclosure on `usb-storage`
rather than UAS. dmesg held 2869 `reset SuperSpeed USB device` lines. Nothing
catches a drop **while CT106 runs**: that is what casa's probe now shows.
