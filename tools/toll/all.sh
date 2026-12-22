#!/usr/bin/env bash
# The whole toll-route data build. Not for the casa box: it needs about 14 GB of memory and 15 GB of disk.
#   [TOLL_TABLES=<private tables dir>] bash tools/toll/all.sh <work dir>
# The states are those in states.txt.
# Leaves graph.bin, geo.bin, rates.json and places.db in <work dir>/data. Map files already in
# <work dir>/osm are used again; delete them to fetch a newer map.
set -euo pipefail
W=$(realpath -m "${1:?usage: all.sh <work dir>}"); R=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$W/osm" "$W/x" "$W/rates" "$W/data" "$W/p"; cd "$R"
[ -f dist/toll/graph.js ] || { echo "run 'npm run build' first"; exit 1; }
both() { local bad=0 p; for p in "$@"; do wait "$p" || bad=1; done; return $bad; }

node tools/toll/rates.mjs "$W/rates" "$W/data/rates.json" ${TOLL_TABLES:+"$TOLL_TABLES"}

# One state: its map, checked, and the roads and places in it.
state() {
  local f="$W/osm/$1.osm.pbf" u="https://download.geofabrik.de/north-america/us/$1-latest.osm.pbf" want
  if [ ! -f "$f" ]; then
    curl -fsSL "$u" -o "$f.part"; want=$(curl -fsSL "$u.md5" | cut -c1-32)
    [ "$(md5sum "$f.part" | cut -c1-32)" = "$want" ] || { echo "$1: the download is damaged"; exit 1; }
    mv "$f.part" "$f"
  fi
  [ "$W/x/$1.v8" -nt "$f" ] || { node --max-old-space-size=7000 tools/toll/extract.mjs "$f" "$W/x/$1.part" && mv "$W/x/$1.part" "$W/x/$1.v8"; }
}
part() { node --max-old-space-size=4500 tools/toll/part.mjs "$W/p/tolls.v8" "$W/x/$1.v8" "$W/p/$1.v8"; }
export -f state part; export W
mapfile -t LIST < <(cut -d' ' -f2 tools/toll/states.txt)
printf '%s\n' "${LIST[@]}" | xargs -P 2 -I{} bash -euo pipefail -c 'state {}'

DAY=$(date -r "$W/osm/${LIST[0]}.osm.pbf" +%F)
places=(); parts=(); while read -r short file name; do places+=("$short:$W/x/$file.v8"); parts+=("$name=$W/p/$file.v8"); done < tools/toll/states.txt
node --max-old-space-size=6000 tools/toll/places.mjs "$W/data" "${places[@]}" & a=$!
( node --max-old-space-size=9000 tools/toll/tolls.mjs "$W/p/tolls.v8" $(printf "$W/x/%s.v8 " "${LIST[@]}")
  printf '%s\n' "${LIST[@]}" | xargs -P 3 -I{} bash -euo pipefail -c 'part {}'
  node --max-old-space-size=12000 tools/toll/build.mjs "$W/data" "${TOLL_MAP_DATE:-$DAY}" "$W/p/tolls.v8" "${parts[@]}" ) & b=$!
both $a $b
node tools/toll/check.mjs "$W/data"
ls -l "$W/data"
