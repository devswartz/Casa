#!/bin/bash
# Regenerates demo/media/audio/ from the texts in ./text (all written for casa;
# no third-party text). Voice: eSpeak NG (GPL-3.0 program; its OUTPUT is not
# covered by the GPL, so the audio is ours). Re-run only if a text changes.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out="$here/../../demo/media/audio"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$out"
say() { espeak-ng -v "$2" -s 150 -p 45 -g 4 -f "$here/text/$1.txt" -w "$tmp/$1.wav"; }
# Book 1 and 2: one mp3 per chapter (the common ABS layout).
for c in keeper-1 keeper-2 keeper-3 fogbell-1 fogbell-2; do
  say "$c" en-gb
  ffmpeg -loglevel error -y -i "$tmp/$c.wav" -ac 1 -ar 22050 -c:a libmp3lame -b:a 24k \
    -metadata title="$c" -metadata comment="casa demo sample, synthetic voice" "$out/$c.mp3"
done
# Book 3: a single m4b with embedded chapters (the other ABS layout).
meta="$tmp/meta.txt"; printf ';FFMETADATA1\ntitle=A Short Guide to Nowhere in Particular\nartist=Ivo Example\n' > "$meta"
start=0; : > "$tmp/list.txt"; n=1
for c in guide-1 guide-2 guide-3; do
  say "$c" en-us
  ms=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$tmp/$c.wav" | awk '{printf "%d", $1*1000}')
  printf '[CHAPTER]\nTIMEBASE=1/1000\nSTART=%d\nEND=%d\ntitle=Part %d\n' "$start" "$((start+ms))" "$n" >> "$meta"
  echo "file '$tmp/$c.wav'" >> "$tmp/list.txt"; start=$((start+ms)); n=$((n+1))
done
ffmpeg -loglevel error -y -f concat -safe 0 -i "$tmp/list.txt" -i "$meta" -map_metadata 1 -map_chapters 1 \
  -ac 1 -ar 22050 -c:a aac -b:a 24k -movflags +faststart -f mp4 "$out/guide.m4b"
for f in "$out"/*; do printf '%s\t%s\t%s\n' "$(basename "$f")" "$(stat -c %s "$f")" \
  "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f")"; done
