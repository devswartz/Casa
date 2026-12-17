# CT115 container-image figure (Apps -> Notivelo -> Storage)

Casa reads `ct115_docker_images_total_bytes` and `ct115_docker_images_reclaimable_bytes`
from Prometheus (CT115's node-exporter textfile collector, dir
`/var/lib/prometheus/node-exporter/`, file `docker_df.prom`). Nothing writes it on CT115
yet: until it does, the row shows "Unavailable", and so does "Other / system" (it needs it).
A file older than 1 h (mtime) is treated as dead and shown as unavailable.

Install on CT115 as root (cron `*/15 * * * *`), script `/usr/local/bin/docker-df-prom`:

```sh
#!/bin/sh
# Any failure: exit non-zero and leave the old file untouched.
# A stale mtime (> 1 h) is the alarm that casa shows.
set -euo pipefail
D=/var/lib/prometheus/node-exporter
OUT=$D/docker_df.prom
# Temp file in the same directory, so mv is an atomic rename.
TMP=$(mktemp "$D/.docker_df.prom.XXXXXX")
trap 'rm -f "$TMP"' EXIT
# A docker failure stops the script here, under set -e.
RAW=$(docker system df --format '{{json .}}')
python3 -I -c '
import sys, json, re
U = {"B":1,"kB":10**3,"KB":10**3,"MB":10**6,"GB":10**9,"TB":10**12,"PB":10**15}
def b(t):
    m = re.fullmatch(r"\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)(?:\s*\([0-9.]+%\))?\s*", t)
    if not m or m[2] not in U: raise ValueError("cannot parse %r" % t)
    return int(round(float(m[1]) * U[m[2]]))
rows = [json.loads(l) for l in sys.stdin.read().splitlines() if l.strip()]
img = [r for r in rows if r.get("Type") == "Images"]
if len(img) != 1: raise ValueError("no unique Images row")
print("ct115_docker_images_total_bytes", b(img[0]["Size"]))
print("ct115_docker_images_reclaimable_bytes", b(img[0]["Reclaimable"]))
' <<<"$RAW" > "$TMP"
# Validate both numbers before anything replaces the good file.
grep -Eq '^ct115_docker_images_total_bytes [0-9]+$' "$TMP"
grep -Eq '^ct115_docker_images_reclaimable_bytes [0-9]+$' "$TMP"
[ "$(wc -l < "$TMP")" -eq 2 ]
chmod 644 "$TMP"
mv "$TMP" "$OUT"
```

The script exits non-zero on any failure and leaves the old file untouched. Only a
fully validated run replaces it, which resets the mtime.

Other / system = CT115 used space (Proxmox) minus container images, database and uploads
(backups are on a separate disk). If those add up to more than used (image sizes can overlap
shared layers) the row says so instead of showing a negative.
