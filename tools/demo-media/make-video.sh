#!/bin/bash
# Regenerates demo/media/video/sample.mp4: 20 s of ffmpeg's built-in testsrc2
# pattern with a caption and a quiet sine tone. Entirely synthetic (no
# third-party footage). H.264 Main + AAC in a faststart MP4, so iPhone Safari
# and AVPlayer direct-play it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out="$here/../../demo/media/video"; mkdir -p "$out"
font=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf
ffmpeg -loglevel error -y \
  -f lavfi -i "testsrc2=size=640x360:rate=24:duration=20" \
  -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=20,volume=0.08" \
  -vf "drawbox=x=0:y=ih-64:w=iw:h=64:color=black@0.6:t=fill,drawtext=fontfile=$font:text='casa demo · sample clip':fontcolor=white:fontsize=26:x=(w-tw)/2:y=h-50" \
  -c:v libx264 -profile:v main -pix_fmt yuv420p -preset slow -crf 34 -maxrate 160k -bufsize 320k -g 48 \
  -c:a aac -b:a 32k -ac 1 -movflags +faststart "$out/sample.mp4"
ls -l "$out/sample.mp4"
