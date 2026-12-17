# CT115 container-image figure (Apps -> Notivelo -> Storage)

Casa reads `ct115_docker_images_total_bytes` and `ct115_docker_images_reclaimable_bytes`
from Prometheus (CT115's node-exporter textfile collector, dir
`/var/lib/prometheus/node-exporter/`, file `docker_df.prom`). Nothing writes it on CT115
yet: until it does, the row shows "Unavailable", and so does "Other / system" (it needs it).
A file older than 1 h (mtime) is treated as dead and shown as unavailable.

Install on CT115 as root (cron `*/15 * * * *`), script `/usr/local/bin/docker-df-prom`:

```sh
#!/bin/sh
set -e
D=/var/lib/prometheus/node-exporter
docker system df --format '{{json .}}' | python3 -c '
import sys, json, re
U = {"B":1,"kB":1e3,"KB":1e3,"MB":1e6,"GB":1e9,"TB":1e12}
def b(t):
    m = re.match(r"\s*([\d.]+)\s*([A-Za-z]+)", t); return int(float(m[1]) * U[m[2]])
for l in sys.stdin:
    r = json.loads(l)
    if r["Type"] == "Images":
        print("ct115_docker_images_total_bytes", b(r["Size"]))
        print("ct115_docker_images_reclaimable_bytes", b(r["Reclaimable"]))
' > "$D/docker_df.prom.tmp"
mv "$D/docker_df.prom.tmp" "$D/docker_df.prom"
```

Other / system = CT115 used space (Proxmox) minus container images, database and uploads
(backups are on a separate disk). If those add up to more than used (image sizes can overlap
shared layers) the row says so instead of showing a negative.
