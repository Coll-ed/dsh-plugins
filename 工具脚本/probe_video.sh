#!/usr/bin/env bash
# 全量技术测量：容器/流/色彩/关键帧/场景切点/逐 0.5s 响度
set -u
IN="C:/Users/34294/Videos/4K Video Downloader+/a2cf98b2-0354-4a33-abbe-04dcb80bce38.mp4"
OUT="D:/AI/AI工具箱/probe_out"
mkdir -p "$OUT"
cd "$OUT" || exit 1

echo "===== 1. FORMAT / STREAMS ====="
ffprobe -v error -show_format -show_streams -of default=noprint_wrappers=0 "$IN" 2>&1 | grep -Ei "codec_name|profile|level|width|height|pix_fmt|color_|field_order|r_frame_rate|avg_frame_rate|nb_frames|duration|bit_rate|channels|sample_rate|channel_layout|brand|encoder|handler|nb_read|format_name|size|TAG" | head -60

echo
echo "===== 2. KEYFRAME / GOP ====="
ffprobe -v error -select_streams v:0 -show_frames -show_entries frame=pts_time,pict_type -of csv=p=0 "$IN" 2>/dev/null | awk -F, '$2=="I"{print "I-frame @"$1}' | head -40

echo
echo "===== 3. SCENE CUTS (scdet threshold=3) ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vf "scdet=threshold=3,metadata=print:file=scd.txt" -an -f null - 2>&1 | head -5
grep -E "scene_score" scd.txt 2>/dev/null | awk -F= '{print $2}' | sort -rn | head -8
echo "--- full cut list ---"
paste -d' ' <(grep -E "pts_time" scd.txt | awk -F= '{print $2}') <(grep -E "scene_score" scd.txt | awk -F= '{print $2}') 2>/dev/null | head -40

echo
echo "===== 4. PER-0.5s RMS (audio rhythm) ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vn -af "asetnsamples=n=24000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=rms.txt" -f null - 2>&1 | head -3
grep -E "RMS_level" rms.txt | awk -F= '{printf "%.1f ", $2} END{print ""}' | head -5

echo
echo "===== 5. LIGHT / COLOR STATS per 0.5s ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vf "fps=2,signalstats,metadata=print:file=stats.txt" -an -f null - 2>&1 | head -3
python - <<'PY'
import re
vals={}
cur=None
for line in open('stats.txt',encoding='utf-8',errors='ignore'):
    m=re.match(r'frame:(\d+)',line.strip())
    if m: cur=int(m.group(1)); vals.setdefault(cur,{})
    m=re.search(r'lavfi\.signalstats\.(\w+)=([-\d.]+)',line)
    if m and cur is not None: vals[cur][m.group(1)]=float(m.group(2))
keys=['YAVG','YMIN','YMAX','SATAVG','SATMAX','HUEAVG','YLOW','YHIGH']
print('frame t(s) ' + ' '.join(f'{k:>8}' for k in keys))
for f in sorted(vals):
    if f%2: continue
    d=vals[f]
    print(f'{f:5d} {f/2:5.1f} ' + ' '.join(f'{d.get(k,float("nan")):8.1f}' for k in keys))
PY
