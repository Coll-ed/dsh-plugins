/**
 * bin.js — ffmpeg / ffprobe 定位与执行。
 *
 * 为什么自己找而不是依赖 PATH：DSH 桌面版从 GUI 启动，进程 PATH 常常不含
 * winget / scoop 装的 bin 目录；插件里 `ffmpeg` 直接 spawn 会 ENOENT，
 * 而用户明明能在终端跑。所以按「显式环境变量 → 常见安装位置 → PATH」逐级探。
 *
 * 判定要用 statSync 而不是 existsSync：后者把所有 errno 吞成 false，
 * 沙箱拒绝（EACCES）会被误报成"没装"，用户就去重装 ffmpeg 了。
 */

import { statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';

const EXE = process.platform === 'win32' ? '.exe' : '';

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 常见安装位置（不含 PATH）。 */
function candidates(name) {
  const file = name + EXE;
  const roots = [
    process.env.DSH_VIDEO_FFMPEG_DIR,
    '%USERPROFILE%\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.0.2-full_build\\bin',
    'C:\\ffmpeg\\bin',
    'C:\\Program Files\\ffmpeg\\bin',
    join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links'),
  ].filter(Boolean);
  return roots.map((r) => join(r, file));
}

let cached = null;

/**
 * 返回 { ffmpeg, ffprobe } 绝对路径（找不到时退回裸命令名，让底层 ENOENT 原样暴露）。
 * @returns {{ffmpeg:string, ffprobe:string}}
 */
export function bins() {
  if (cached) return cached;
  const pick = (name) => {
    const explicit = process.env[`DSH_${name.toUpperCase()}_PATH`] || process.env[`${name.toUpperCase()}_PATH`];
    if (explicit && isFile(explicit)) return explicit;
    for (const c of candidates(name)) {
      if (isFile(c)) return c;
    }
    return name; // 交给 PATH
  };
  cached = { ffmpeg: pick('ffmpeg'), ffprobe: pick('ffprobe') };
  return cached;
}

/**
 * 跑一条命令，返回 { code, stdout, stderr }。**不抛**：调用方要能看到原始 stderr。
 * @param {string} file
 * @param {string[]} args
 * @param {{timeoutMs?:number}} [opts]
 */
export function run(file, args, opts = {}) {
  const timeout = opts.timeoutMs ?? 60_000;
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
          stdout: stdout || '',
          stderr: stderr || (err ? String(err.message || err) : ''),
        });
      },
    );
  });
}

/**
 * 跑 ffprobe 读容器头。**不花图片 token**，任何出图之前都该先调它。
 * @param {string} input
 */
export async function probe(input) {
  const { ffprobe } = bins();
  const r = await run(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration,size,format_name',
    '-show_entries', 'stream=index,codec_type,codec_name,width,height,r_frame_rate,duration,sample_rate,channels',
    '-of', 'json',
    input,
  ], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`ffprobe 失败：${r.stderr.trim().slice(0, 400)}`);
  let raw;
  try {
    raw = JSON.parse(r.stdout);
  } catch {
    throw new Error('ffprobe 输出不是 JSON');
  }
  const streams = Array.isArray(raw.streams) ? raw.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const dur = Number(raw?.format?.duration) || Number(video?.duration) || 0;
  const fpsRaw = String(video?.r_frame_rate || '');
  const [num, den] = fpsRaw.split('/').map(Number);
  return {
    duration: round(dur, 3),
    width: video?.width ?? null,
    height: video?.height ?? null,
    fps: Number.isFinite(num) && Number.isFinite(den) && den ? round(num / den, 3) : null,
    vcodec: video?.codec_name ?? null,
    hasAudio: Boolean(audio),
    audio: audio ? { codec: audio.codec_name, rate: Number(audio.sample_rate) || null, channels: Number(audio.channels) || null } : null,
    sizeBytes: Number(raw?.format?.size) || null,
    format: raw?.format?.format_name ?? null,
  };
}

export function round(n, p = 2) {
  const f = 10 ** p;
  return Math.round(n * f) / f;
}

/** 秒 → "M:SS.s" 便于人读。 */
export function clock(t) {
  const s = Math.max(0, Number(t) || 0);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest.toFixed(1).padStart(4, '0')}`;
}

/** 至少 2 且是偶数（yuv420 滤波要求偶数尺寸）。 */
export function even(n) {
  return Math.max(2, Math.round(n / 2) * 2);
}
