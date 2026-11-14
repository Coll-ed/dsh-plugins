#!/usr/bin/env bash
set -u
IN="D:/Steam/steamapps/workshop/content/431960/2988721064/x恶毒x后 2k.mp4"
OUT="D:/AI/AI工具箱/probe_out2"
mkdir -p "$OUT"; cd "$OUT" || exit 1

echo "===== 1. STREAMS ====="
ffprobe -v error -show_format -show_streams -of default=noprint_wrappers=1 "$IN" 2>&1 | grep -Ei "codec_name|profile|level|width|height|pix_fmt|color_|r_frame_rate|avg_frame_rate|nb_frames|^duration|bit_rate|channels|sample_rate|format_name|^size|TAG:" | head -40

echo
echo "===== 2. KEYFRAMES (count only) ====="
ffprobe -v error -select_streams v:0 -show_frames -show_entries frame=pict_type -of csv=p=0 "$IN" 2>/dev/null | grep -c "^I" | sed 's/^/I-frame count: /'

echo
echo "===== 3. PER-5s RMS ====="
ffmpeg -hide_banner -loglevel error -i "$IN" -vn -af "asetnsamples=n=240000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=rms.txt" -f null - 2>&1 | head -3
grep -E "RMS_level" rms.txt | awk -F= '{printf "%.1f ", $2} END{print ""}' | head -3

echo
echo "===== 4. LUMA/COLOR per 5s ====="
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
