#!/usr/bin/env bash
# Provision the vector map (map-next, docs/map-next.md): PMTiles extracts,
# fonts and sprites under <data>/map/, read by src/vectiles.ts.
#
#   bash scripts/map-next-provision.sh [--data DIR] [--build YYYYMMDD] [--bbox W,S,E,N] [--maxzoom 15] [--dry-run]
#
# On CT117, from the casa checkout: --data pointing at casa's data directory
# (the container sees it as /data/map; casa opens archives at first use, and
# `GET /api/v1/tiles/vec/meta` reports what it found).
#
# What it writes (default bbox = Wisconsin, z0-15; measured 2026-12-09):
#   world-z6.pmtiles      ~45 MB   the whole world to zoom 6 (zoomed-out view, travel)
#   region-z15.pmtiles    ~695 MB  the bbox to zoom 15 (MapLibre overzooms to 19)
#   assets/fonts          ~11 MB   Noto Sans Regular/Medium/Italic, all glyph ranges (OFL)
#   assets/sprites        ~120 KB  light and dark icon sheets
# Everything is written beside the target and renamed into place, so a failed
# run leaves the previous map untouched. It refuses to start without room for
# the new region plus 1 GB.
#
# Data: OpenStreetMap (ODbL) via the Protomaps daily build; attribution
# "Protomaps © OpenStreetMap" is shown on the map. Tooling: go-pmtiles (BSD-3),
# pinned and checksum-verified.
set -euo pipefail

DATA=./data
BUILD=""
BBOX="-93.2,42.3,-86.2,47.4"
MAXZOOM=15
DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --data) DATA=$2; shift 2 ;;
    --build) BUILD=$2; shift 2 ;;
    --bbox) BBOX=$2; shift 2 ;;
    --maxzoom) MAXZOOM=$2; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

PMV=1.31.2
OUT="$DATA/map"
BIN="$OUT/.bin"
mkdir -p "$OUT/assets" "$BIN"

if [ ! -x "$BIN/pmtiles-$PMV" ]; then
  tmp=$(mktemp -d)
  base="https://github.com/protomaps/go-pmtiles/releases/download/v$PMV"
  tgz="go-pmtiles_${PMV}_Linux_x86_64.tar.gz"
  curl -fsSL -o "$tmp/$tgz" "$base/$tgz"
  # Pinned digest of the release asset (GitHub's published sha256 for v1.31.2).
  echo "3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f  $tmp/$tgz" | sha256sum -c -
  tar xzf "$tmp/$tgz" -C "$tmp" pmtiles
  install -m 755 "$tmp/pmtiles" "$BIN/pmtiles-$PMV"
  rm -rf "$tmp"
fi
PM="$BIN/pmtiles-$PMV"

if [ -z "$BUILD" ]; then
  BUILD=$(curl -fsSL https://build-metadata.protomaps.dev/builds.json | python3 -c 'import json,sys; print(json.load(sys.stdin)[-1]["key"].removesuffix(".pmtiles"))')
fi
URL="https://build.protomaps.com/$BUILD.pmtiles"
echo "build $BUILD, bbox $BBOX, z0-$MAXZOOM -> $OUT"

size=$("$PM" extract "$URL" /dev/null --bbox="$BBOX" --maxzoom="$MAXZOOM" --dry-run 2>&1 | sed -n 's/.*archive size of \([0-9.]*\) \([KMG]B\).*/\1 \2/p' | tail -1)
echo "region archive: ${size:-unknown size}"
[ "$DRY" = 1 ] && exit 0
need_mb=$(echo "$size" | awk '{m=$1; if($2=="GB")m*=1024; if($2=="KB")m/=1024; print int(m)+1024}')
free_mb=$(df -Pm "$OUT" | awk 'NR==2{print $4}')
if [ "${need_mb:-0}" -gt "$free_mb" ]; then
  echo "not enough disk: need ${need_mb} MB, have ${free_mb} MB free on $(df -P "$OUT" | awk 'NR==2{print $6}')" >&2
  exit 1
fi

"$PM" extract "$URL" "$OUT/.world-z6.pmtiles.tmp" --maxzoom=6 --download-threads=4
"$PM" extract "$URL" "$OUT/.region.pmtiles.tmp" --bbox="$BBOX" --maxzoom="$MAXZOOM" --download-threads=4
"$PM" verify "$OUT/.world-z6.pmtiles.tmp"
"$PM" verify "$OUT/.region.pmtiles.tmp"

A=https://raw.githubusercontent.com/protomaps/basemaps-assets/main
tmpa="$OUT/.assets.tmp"; rm -rf "$tmpa"; mkdir -p "$tmpa/sprites" "$tmpa/fonts"
for f in light light@2x dark dark@2x; do for e in json png; do curl -fsSL -o "$tmpa/sprites/$f.$e" "$A/sprites/v4/$f.$e"; done; done
for font in "Noto Sans Regular" "Noto Sans Medium" "Noto Sans Italic"; do
  mkdir -p "$tmpa/fonts/$font"
  for i in $(seq 0 255); do s=$((i * 256)); echo "$s-$((s + 255))"; done \
    | xargs -P 8 -I{} curl -fsSL -o "$tmpa/fonts/$font/{}.pbf" "$A/fonts/${font// /%20}/{}.pbf" || true
done
curl -fsSL -o "$tmpa/fonts/OFL.txt" "$A/fonts/OFL.txt"

mv -f "$OUT/.world-z6.pmtiles.tmp" "$OUT/world-z6.pmtiles"
mv -f "$OUT/.region.pmtiles.tmp" "$OUT/region-z$MAXZOOM.pmtiles"
rm -rf "$OUT/assets.old"; [ -d "$OUT/assets" ] && mv "$OUT/assets" "$OUT/assets.old"; mv "$tmpa" "$OUT/assets"; rm -rf "$OUT/assets.old"
echo "$BUILD" > "$OUT/BUILD"
du -sh "$OUT"/*.pmtiles "$OUT/assets"
echo "done. casa opens the archives at first use after a restart (or the next deploy)."
