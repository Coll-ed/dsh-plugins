#!/usr/bin/env bash
set -u
IN="C:/Users/34294/Videos/4K Video Downloader+/[BurryFuzz] Columbina - H動漫_裏番_線上看 - hanime169.net.mp4"
OUT="D:/AI/AI工具箱/probe_out3"
mkdir -p "$OUT"; cd "$OUT" || exit 1

echo "===== STREAMS ====="
ffprobe -v error -show_format -show_streams -of default=noprint_wrappers=1 "$IN" 2>&1 | grep -Ei "codec_name|profile|^level|width|height|pix_fmt|color_|r_frame_rate|nb_frames|^duration|bit_rate|channels|sample_rate|^size|TAG:enc|TAG:creat" | head -30

echo
echo "===== KEYFRAME COUNT ====="
ffprobe -v error -select_streams v:0 -show_frames -show_entries frame=pict_type -of csv=p=0 "$IN" 2>/dev/null | grep -c "^I"

echo
echo "===== SCENE CUTS (scdet threshold=10) ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vf "scdet=threshold=10" -an -f null - 2>&1 | grep -i "scene" | head -60
echo "--- lavfi.scd.time ---"
ffmpeg -hide_banner -loglevel error -i "$IN" -vf "scdet=threshold=10,metadata=print:file=scd.txt" -an -f null - 2>&1 | head -2
grep -oE "pts_time:[0-9.]+|scene_score=[0-9.]+" scd.txt 2>/dev/null | paste - - 2>/dev/null | head -80

echo
echo "===== PER-2s RMS ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vn -af "asetnsamples=n=96000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=rms.txt" -f null - 2>&1 | head -3
grep -E "RMS_level" rms.txt | awk -F= '{printf "%.1f ", $2} END{print ""}' | head -3

echo
echo "===== LUMA/COLOR per 5s ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vf "fps=0.2,signalstats,metadata=print:file=stats.txt" -an -f null - 2>&1 | head -3
python - <<'PY'
import re
vals={}; cur=None
for line in open('stats.txt',encoding='utf-8',errors='ignore'):
    m=re.match(r'frame:(\d+)',line.strip())
    if m: cur=int(m.group(1)); vals.setdefault(cur,{})
    m=re.search(r'lavfi\.signalstats\.(\w+)=([-\d.]+)',line)
    if m and cur is not None: vals[cur][m.group(1)]=float(m.group(2))
keys=['YAVG','YMIN','YMAX','SATAVG','SATMAX','HUEAVG']
print('t(s)  ' + ' '.join(f'{k:>7}' for k in keys))
for f in sorted(vals):
    d=vals[f]
    print(f'{f*5:5.0f} ' + ' '.join(f'{d.get(k,float("nan")):7.1f}' for k in keys))
PY
