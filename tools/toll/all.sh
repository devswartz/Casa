#!/usr/bin/env bash
# The whole toll-route data build. Not for the casa box: it needs about 9 GB of memory and 2 GB of disk.
#   bash tools/toll/all.sh <work dir>
# Leaves graph.bin, geo.bin, rates.json and places.db in <work dir>/data. Map files already in
# <work dir>/osm are used again; delete them to fetch a newer map.
set -euo pipefail
W=$(realpath -m "${1:?usage: all.sh <work dir>}"); R=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$W/osm" "$W/x" "$W/rates" "$W/data"; cd "$R"
[ -f dist/toll/graph.js ] || { echo "run 'npm run build' first"; exit 1; }
both() { local bad=0 p; for p in "$@"; do wait "$p" || bad=1; done; return $bad; }

node tools/toll/rates.mjs "$W/rates" "$W/data/rates.json"

pids=()
for s in illinois indiana ohio; do (
  f="$W/osm/$s.osm.pbf"; u="https://download.geofabrik.de/north-america/us/$s-latest.osm.pbf"
  if [ ! -f "$f" ]; then
    curl -fsSL "$u" -o "$f.part"; want=$(curl -fsSL "$u.md5" | cut -c1-32)
    [ "$(md5sum "$f.part" | cut -c1-32)" = "$want" ] || { echo "$s: the download is damaged"; exit 1; }
    mv "$f.part" "$f"
  fi
  node --max-old-space-size=5000 tools/toll/extract.mjs "$f" "$W/x/$s.v8"
) & pids+=($!); done
both "${pids[@]}"

DAY=$(date -r "$W/osm/illinois.osm.pbf" +%F)
node --max-old-space-size=6000 tools/toll/places.mjs "$W/data" "IL:$W/x/illinois.v8" "IN:$W/x/indiana.v8" "OH:$W/x/ohio.v8" & a=$!
node --max-old-space-size=9000 tools/toll/build.mjs "$W/data" "${TOLL_MAP_DATE:-$DAY}" "$W"/x/{illinois,indiana,ohio}.v8 & b=$!
both $a $b
ls -l "$W/data"
