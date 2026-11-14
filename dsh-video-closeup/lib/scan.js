/**
 * scan.js — **测量，不下结论**。
 *
 * 这一层只回答"变了多少"：均匀取样、相邻帧差分（全帧/边缘/中心）、
 * 直方图距离、切镜区间、部位质心位移与相位。
 *
 * 为什么把判断全部拿掉（静止/循环/主体动作/动作周期/覆盖率阈值）：
 * 那些都是**看法**。看法归模型 —— 它拿到 `边缘 P75=20.3 / 中心 38.1 / 直方图 0.05`
 * 之后要先看素材再自己判"背景静止只是主体在动"。工具替它判，等于把它的眼睛
 * 蒙上一半还要它写结论；判错时也分不清是"看错"还是"工具告诉它的"。
 *
 * 唯一保留的"阈值"是 `cutPoints` 的切镜判据 —— 那是**测量口径**
 * （帧差 ≥ 阈值即为构图突变），输出的是区间位置，不是"所以这段是快剪"。
 */

import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { bins, even, round } from './bin.js';

/** 二进制输出专用（run() 是 utf8 的，raw 视频会坏）。 */
function runBuf(file, args, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true, encoding: 'buffer' }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: stdout || Buffer.alloc(0),
        stderr: stderr ? stderr.toString('utf8') : '',
      });
    });
  });
}

export const DIFF_W = 64;
export const DIFF_H = 36;

/**
 * 均匀采样点。step 会按 maxCount 自动放大，避免用户写 step:0.2 直接炸出几百帧。
 * @returns {number[]}
 */
export function samplePoints(from, to, step, maxCount = 40) {
  const span = Math.max(0.1, to - from);
  let s = Math.max(0.2, Number(step) || 0);
  if (!s) s = Math.max(1, span / 20);
  let n = Math.floor(span / s) + 1;
  if (n > maxCount) {
    s = span / (maxCount - 1);
    n = maxCount;
  }
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(round(from + i * s, 3));
  return out;
}

/**
 * 32-bin 灰度直方图（归一化）。**对整体位移与亮度漂移不敏感**，只反映"画面内容的统计构成"。
 *
 * 为什么要它：像素级差分在镜头缓慢推拉时会整体抬高 —— 桌面一像素没动，
 * 4 个金色方框也只是跟着平移了两三像素，边缘差就推到 11 以上。
 * 直方图对这类整体漂移几乎不动（<0.05），而真换底（红→白→蓝天）会跳到 0.5 以上。
 * —— 它是给模型判"背景到底变没变"的第二个维度，不是判定本身。
 */
function histOf(buf) {
  const h = new Float64Array(32);
  for (let i = 0; i < buf.length; i += 1) h[buf[i] >> 3] += 1;
  for (let i = 0; i < 32; i += 1) h[i] /= buf.length;
  return h;
}

/** 两张直方图的 L1/2 距离，0~1。 */
function histDist(a, b) {
  let s = 0;
  for (let i = 0; i < 32; i += 1) s += Math.abs(a[i] - b[i]);
  return s / 2;
}

/**
 * 一次抽出全部样本的灰度缩略图，算相邻差分。
 *
 * 语义：diff(at) = frame(at) − frame(at−step)，即"**这一格与上一格之间**变了多少"。
 * histDiff 是同一对帧的直方图距离 —— 内容构成有没有变。
 *
 * @returns {Promise<Array<{at:number, diffAll:number|null, diffEdge:number|null, diffCore:number|null, histDiff:number|null}>>}
 */
export async function diffSeries(input, from, to, step) {
  const { ffmpeg } = bins();
  const span = Math.max(0.1, to - from);
  const r = await runBuf(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(Math.max(0, from)),
    '-t', String(span),
    '-i', input,
    '-vf', `fps=1/${step},scale=${DIFF_W}:${DIFF_H},format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ]);
  const frameSize = DIFF_W * DIFF_H;
  const count = Math.floor(r.stdout.length / frameSize);
  if (r.code !== 0 || count === 0) return [];
  const out = [];
  let prev = null;
  let prevHist = null;
  for (let i = 0; i < count; i += 1) {
    const cur = r.stdout.subarray(i * frameSize, (i + 1) * frameSize);
    const at = round(from + i * step, 3);
    const curHist = histOf(cur);
    if (!prev) {
      out.push({ at, diffAll: null, diffEdge: null, diffCore: null, histDiff: null });
    } else {
      let sumAll = 0;
      let sumEdge = 0;
      let nEdge = 0;
      let sumCore = 0;
      let nCore = 0;
      for (let y = 0; y < DIFF_H; y += 1) {
        for (let x = 0; x < DIFF_W; x += 1) {
          const d = Math.abs(cur[y * DIFF_W + x] - prev[y * DIFF_W + x]);
          sumAll += d;
          const inEdge = x < DIFF_W * 0.2 || x > DIFF_W * 0.8 || y < DIFF_H * 0.2 || y > DIFF_H * 0.8;
          if (inEdge) {
            sumEdge += d;
            nEdge += 1;
          } else if (x > DIFF_W * 0.3 && x < DIFF_W * 0.7 && y > DIFF_H * 0.25 && y < DIFF_H * 0.75) {
            sumCore += d;
            nCore += 1;
          }
        }
      }
      out.push({
        at,
        diffAll: round(sumAll / (DIFF_W * DIFF_H), 2),
        diffEdge: nEdge ? round(sumEdge / nEdge, 2) : null,
        diffCore: nCore ? round(sumCore / nCore, 2) : null,
        histDiff: round(histDist(prevHist, curHist), 4),
      });
    }
    prev = cur;
    prevHist = curHist;
  }
  return out;
}

/**
 * 切镜 / 构图突变点。用**全帧** diffAll 判断。
 *
 * 阈值不能只用「中位数 × N」：整段都在动的时候（转场动画、手持跟拍），中位数本身
 * 就高，×3 之后会抬到 90+，唯一真正的突变反而够不着 —— 实测 94.02 的帧差被判成
 * "没有切镜"。所以加**绝对上限**：再剧烈的段落，阈值也不超过 28；
 * 同时最多只取最强的 3 个点，避免整段标满。
 *
 * 语义仍要记住：diff(at) = frame(at) − frame(at−step)，
 * 标出来的位置表示**两个采样点之间**发生了切换，不是"这一秒就是切点"。
 *
 * @returns {number[]} 切换区间右端的秒数
 */
export function cutPoints(series) {
  const vals = series.filter((s) => s.diffAll !== null).map((s) => s.diffAll).sort((a, b) => a - b);
  if (vals.length === 0) return [];
  const med = vals[Math.floor((vals.length - 1) / 2)];
  const thr = Math.min(28, Math.max(15, med * 2.5));
  return series
    .filter((s) => s.diffAll !== null && s.diffAll >= thr)
    .sort((a, b) => b.diffAll - a.diffAll)
    .slice(0, 3)
    .map((s) => s.at)
    .sort((a, b) => a - b);
}

/**
 * 均匀帧序列图：一次 ffmpeg 出 N 张 png，供上层拼宫格。
 *
 * @param {number} avg 平均帧窗口（>1 时先 tmix 再抽帧）—— 原文【0】
 *   「再做一个触发阈值低的**平均截图**」：慢节奏的周期动作在单帧抽样里容易被
 *   噪声淹没，先做 N 帧滑动平均能把位移信号提出来。
 * @returns {Promise<{files:string[], step:number, from:number}>}
 */
export async function frameSequence(input, from, to, step, dir, height = 360, avg = 0) {
  const { ffmpeg } = bins();
  const span = Math.max(0.1, to - from);
  const pattern = `${dir.replace(/\\/g, '/')}/s-%03d.png`;
  await new Promise((resolve) => {
    execFile(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(Math.max(0, from)),
      '-t', String(span),
      '-i', input,
      '-vf', `${avg > 1 ? `tmix=frames=${Math.min(9, Math.max(2, Math.round(avg)))}:weights='1',` : ''}fps=1/${step},scale=-2:${even(height)}`,
      '-start_number', '0',
      '-y', pattern,
    ], { timeout: 180_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, () => resolve(null));
  });
  const files = (await readdir(dir))
    .filter((f) => /^s-\d+\.png$/.test(f))
    .sort()
    .map((f) => join(dir, f));
  return { files, step, from };
}

/**
 * 部位级时序 —— 给几个 box，返回它们在多帧上的**质心位移序列**与**相互相位差**。
 *
 * 为什么需要它：整幅差分只能告诉你"这里在动"，说不出"谁先动谁后动"。
 * 而软组织相对躯干的**延迟**才是"被动带动"的证据 ——
 * 乳房比髋慢半拍，就说明它是被躯干带着甩的，不是自己在动。
 *
 * 输出只有位移序列与滞后帧数；"这是主动还是被动"由模型判断。
 */
export async function partSeries(input, from, to, boxes, dir, n = 18) {
  const { ffmpeg } = bins();
  const W = 192;
  const H = 108;
  const span = Math.max(0.2, to - from);
  const count = Math.max(6, Math.min(40, Math.round(n)));
  const fps = count / span;
  const raw = await new Promise((resolve) => {
    const chunks = [];
    const cp = execFile(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(Math.max(0, from)), '-t', String(span), '-i', input,
      '-vf', `fps=${fps.toFixed(4)},scale=${W}:${H},format=gray`,
      '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ], { timeout: 180_000, maxBuffer: 128 * 1024 * 1024, windowsHide: true, encoding: 'buffer' });
    cp.stdout.on('data', (d) => chunks.push(d));
    cp.on('close', () => resolve(Buffer.concat(chunks)));
  }).catch(() => null);

  const frameBytes = W * H;
  if (!raw || raw.length < frameBytes * 2) return { series: [], lag: null, fps };
  const frames = Math.floor(raw.length / frameBytes);

  const series = boxes.map((box) => ({ box, cx: [], cy: [] }));
  for (let f = 0; f < frames; f += 1) {
    const off = f * frameBytes;
    for (let bi = 0; bi < boxes.length; bi += 1) {
      const [bx, by, bw, bh] = boxes[bi];
      const x0 = Math.max(0, Math.floor(bx * W));
      const y0 = Math.max(0, Math.floor(by * H));
      const x1 = Math.min(W, Math.ceil((bx + bw) * W));
      const y1 = Math.min(H, Math.ceil((by + bh) * H));
      let sum = 0; let wsum = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) { sum += raw[off + y * W + x]; wsum += 1; }
      }
      const mean = wsum ? sum / wsum : 0;
      let mx = 0; let my = 0; let mw = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const wgt = Math.abs(raw[off + y * W + x] - mean);
          mx += x * wgt; my += y * wgt; mw += wgt;
        }
      }
      series[bi].cx.push(mw ? Math.round((mx / mw) * 1000) / 1000 : 0);
      series[bi].cy.push(mw ? Math.round((my / mw) * 1000) / 1000 : 0);
    }
  }

  const diff = (arr) => arr.slice(1).map((v, i) => v - arr[i]);
  let lag = null;
  if (series.length >= 2) {
    const a = diff(series[0].cx);
    const b = diff(series[1].cx);
    const maxLag = Math.max(1, Math.min(6, Math.floor(a.length / 3)));
    let best = 0; let bestScore = -Infinity;
    for (let L = -maxLag; L <= maxLag; L += 1) {
      let s = 0; let c = 0;
      for (let i = 0; i < a.length; i += 1) {
        const j = i + L;
        if (j < 0 || j >= b.length) continue;
        s += a[i] * b[j]; c += 1;
      }
      if (c < 3) continue;
      const score = s / c;
      if (score > bestScore) { bestScore = score; best = L; }
    }
    lag = { a: 0, b: 1, frames: best, sec: Math.round((best / fps) * 100) / 100 };
  }

  return { series, lag, fps: Math.round(fps * 100) / 100, frames };
}
