#!/usr/bin/env bash
set -u
IN="C:/Users/34294/Videos/4K Video Downloader+/[BurryFuzz] Columbina - H動漫_裏番_線上看 - hanime169.net.mp4"
OUT="D:/AI/AI工具箱/frames_columbina"
mkdir -p "$OUT"

for t in 3 7 10 12 14 16 20 24 32 36 40 50 64 70 78; do
  ffmpeg -hide_banner -loglevel error -i "$IN" -ss "$t" -frames:v 1 -q:v 2 "$OUT/t${t}s.png" 2>&1
  if [ -f "$OUT/t${t}s.png" ]; then
    echo "OK  $t s  -> $(du -h "$OUT/t${t}s.png" | cut -f1)"
  else
    echo "FAIL $t s"
  fi
done
ls -la "$OUT"
