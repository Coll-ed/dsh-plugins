/**
 * frame.js — 抽帧、部位裁剪、放大、网格、合成宫格。
 *
 * 设计要点（对着「模型看拼图会看成浆糊」这个老问题）：
 *
 * 1. **单帧不要一路缩**。`video_storyboard` 的格子 462×195，脸只有 60px 宽，
 *    虹膜/牙齿/汗光根本不存在于像素里。这里改成「原帧 → 按 box 裁 → 拉回
 *    cell 尺寸」，裁哪里由调用方指定，所以同一帧可以被看 4 次不同部位。
 *
 * 2. **先网格后裁剪**。不给网格，模型没法把"脸在画面中间偏上"翻译成归一化坐标。
 *    `gridFrame()` 叠 4×4 网格，返回的文本里写清原点与步长，模型就能开口说 box。
 *
 * 3. **格子跟着部位的长宽比走，不留黑边**。第一版把每格压成正方形，结果一条
 *    864×274 的面部横条塞进 520×520 的框里，上下各 120px 纯黑 —— 像素白扔，
 *    细节反而更小。现在格高固定、格宽按区域实际比例给（夹在 0.55~2.6 之间），
 *    合成时按各自宽度累计坐标。
 *
 * 4. **格子带序号**。烧 `1 face 3.2s` 进图，返回文本里给同一份目录。
 */

import { readFile, writeFile, mkdir, rm, readdir, stat, rmdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bins, run, even, round } from './bin.js';

/** 二进制输出专用（run() 是 utf8 的，raw 视频/灰度图会坏）。 */
function runBuf(file, args, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'buffer' }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: stdout || Buffer.alloc(0),
        stderr: stderr ? stderr.toString('utf8') : '',
      });
    });
  });
}

/**
 * 部位预设（归一化 x,y,w,h，原点左上）。数值挑得让 **16:9 画面下裁出来的长宽比
 * 落在 1~2 之间** —— 否则格子要么留黑边、要么把长条压扁。
 * 竖屏素材会整体反过来，所以它只是起点，真用起来基本都要按网格微调。
 */
export const PRESETS = {
  full: [0, 0, 1, 1],
  head: [0.24, 0.00, 0.30, 0.46],
  face: [0.28, 0.06, 0.24, 0.34],
  neck: [0.34, 0.28, 0.20, 0.14],
  chest: [0.24, 0.26, 0.36, 0.26],
  shoulders: [0.16, 0.18, 0.52, 0.22],
  waist: [0.24, 0.42, 0.36, 0.24],
  torso: [0.22, 0.14, 0.34, 0.58],
  hands: [0.14, 0.34, 0.44, 0.42],
  legs: [0.22, 0.52, 0.28, 0.62],
  feet: [0.18, 0.78, 0.50, 0.40],
  // **接触区**（交合处 / 手与物 / 口与物）—— 不是人体部位，是"判定发生什么"的关键区。
  // 判「插入 / 在外 / 拔出 / 注种」之前必须裁这一块；只凭全景推，必错（实战踩过）。
  contact: [0.34, 0.32, 0.32, 0.42],
  left: [0, 0, 0.5, 1],
  right: [0.5, 0, 0.5, 1],
};

/** 格宽 / 格高 的夹取范围：超了就裁掉长边，不够才补黑边（两害取其轻）。 */
const MIN_ASPECT = 0.55;
const MAX_ASPECT = 2.6;

/** 合成后整图的上限。一步工具结果超了这个量级，图片 token 会盖过文本本身。 */
const STACK_MAX_W = 1600;
const STACK_MAX_H = 1600;

const FONT_CANDIDATES = [
  // 中文字体优先：部位名是中文（脸部/手部…），arial 只有拉丁字形，
  // 烧上去会变成一排方块 —— 实测格内标签全是「□□」。
  'C:\\Windows\\Fonts\\msyh.ttc',
  'C:\\Windows\\Fonts\\simhei.ttf',
  'C:\\Windows\\Fonts\\Deng.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
];

export function fontFile() {
  for (const f of FONT_CANDIDATES) if (existsSync(f)) return f;
  return null;
}

/**
 * 每次调用一个独立临时目录，结束由调用方 rm。
 *
 * **但 finally 不保证跑得到**：工具被 120s 超时守卫掐断、或进程直接崩，那一轮的
 * 帧和格子就永久留在 TEMP 里（实测攒到 5.3 MB 才被发现）。所以每次开新目录前
 * 先扫一遍同级、清掉超过一小时的死目录 —— 一小时远大于任何单次调用的耗时，
 * 不会误删并发中的另一轮。
 */
export async function tempDir(tag) {
  const root = join(tmpdir(), 'dsh-closeup');
  await mkdir(root, { recursive: true });
  await sweepStale(root);
  const dir = join(root, `${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** 清掉 root 下超过 maxAgeMs 的子目录（中断/崩溃留下的孤儿）。 */
async function sweepStale(root, maxAgeMs = 60 * 60 * 1000) {
  try {
    const now = Date.now();
    const entries = await readdir(root, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(root, e.name);
      try {
        const st = await stat(p);
        if (now - st.mtimeMs > maxAgeMs) await rm(p, { recursive: true, force: true });
      } catch { /* 正被别的调用用着，下次再说 */ }
    }
  } catch { /* 扫不动就算了，别让它变成新的失败点 */ }
}

export async function cleanup(dir) {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch { /* 临时目录删不掉不影响结果 */ }
  // 顺手收掉空的父壳；还有别的并发调用在跑时 rmdir 会 ENOTEMPTY 失败，忽略即可
  try {
    await rmdir(join(tmpdir(), 'dsh-closeup'));
  } catch { /* 非空或不存在，都正常 */ }
}

/** 读 PNG 头拿尺寸（比再跑一次 ffprobe 快）。 */
export async function pngSize(path) {
  const buf = await readFile(path);
  if (buf.length > 24 && buf[12] === 0x49 && buf[13] === 0x48) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

/**
 * 抽一帧到 PNG。**源高度上限 2160**：再大对"看清细节"没有增益，只是慢。
 * @returns {Promise<{path:string,width:number,height:number}>}
 */
export async function grab(input, at, dir, name = 'frame') {
  const { ffmpeg } = bins();
  const out = join(dir, `${name}.png`);
  const r = await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(Math.max(0, at)),
    '-i', input,
    '-frames:v', '1',
    '-vf', 'scale=min(2160\\,iw):-2',
    '-y', out,
  ], { timeoutMs: 90_000 });
  if (r.code !== 0 || !existsSync(out)) {
    throw new Error(`抽帧失败（${at}s）：${(r.stderr || '').trim().slice(0, 300) || '无输出文件'}`);
  }
  const size = await pngSize(out);
  return { path: out, ...size };
}

/** 把像素坐标夹回画面内，并保证宽高是偶数且 ≥ 8。 */
function clampBox(box, W, H) {
  let [x, y, w, h] = box;
  x = Math.min(Math.max(0, Math.round(x)), Math.max(0, W - 8));
  y = Math.min(Math.max(0, Math.round(y)), Math.max(0, H - 8));
  w = Math.min(Math.max(8, Math.round(w)), W - x);
  h = Math.min(Math.max(8, Math.round(h)), H - y);
  return [x, y, even(w), even(h)];
}

/**
 * 归一化区域 → 像素区域。接受预设名 / [x,y,w,h] / {name, box:[...]}。
 * 值明显 >1 时按像素解释（有人在别处见过像素写法，不必报错到让人重写）。
 */
function canonPresetKey(nm) {
  const t = String(nm || '').trim().toLowerCase();
  const map = {
    头部: 'head', 脸: 'face', 脸部: 'face', 面部: 'face', 颈部: 'neck', 胸: 'chest', 胸部: 'chest',
    肩: 'shoulders', 肩部: 'shoulders', 躯干: 'torso', 腹部: 'waist', 腰: 'waist', 腰部: 'waist',
    臀: 'legs', 臀部: 'legs', 髋: 'legs', 手: 'hands', 手部: 'hands', 腿: 'legs', 腿部: 'legs',
    脚: 'feet', 足: 'feet', 足部: 'feet', 半幅: 'full',
    // 判定区（不是人体部位）
    接触区: 'contact', 交合处: 'contact', 交合点: 'contact', 插入处: 'contact', 接触点: 'contact',
    性器: 'contact', 生殖器: 'contact', 阴部: 'contact', 结合处: 'contact', 口部: 'contact',
  };
  return map[t] || t;
}

export function resolveRegion(spec, frame) {
  let name = 'region';
  let box;
  if (typeof spec === 'string') {
    name = spec;
    // 兜底：中文/单复数都归一到 PRESETS 的键，否则会静默落成整帧
    box = PRESETS[canonPresetKey(spec)] || PRESETS.full;
  } else if (Array.isArray(spec)) {
    box = spec;
  } else if (spec && typeof spec === 'object') {
    name = String(spec.name || spec.label || 'region');
    box = Array.isArray(spec.box) ? spec.box : [spec.x, spec.y, spec.w, spec.h];
  } else {
    box = PRESETS.full;
  }
  const nums = box.map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(`region「${name}」的 box 必须是 4 个归一化数 [x,y,w,h]，收到 ${JSON.stringify(box)}`);
  }
  const px = nums.some((n) => n > 1)
    ? nums
    : [nums[0] * frame.width, nums[1] * frame.height, nums[2] * frame.width, nums[3] * frame.height];
  return { label: name, px: clampBox(px, frame.width, frame.height) };
}

/**
 * 候选点。**它们只画中心十字，不画边框** ——
 * 画完整框会被当成答案照抄：实测 7.5s 那帧人物偏右，通用 face 框整个落在背上，
 * 照着裁就得到一张"背"，然后写下"脸离场"。十字只回答"通用比例认为中心在这"，
 * 挪多少仍然要人看画面决定。
 */
const CANDIDATE_BOXES = [
  ['head', 'red'],
  ['face', 'orange'],
  ['torso', 'blue'],
  ['hands', 'lime'],
  ['waist', 'magenta'],
  ['legs', 'yellow'],
  ['feet', 'cyan'],
];

/**
 * 叠 4×4 网格 + 候选部位框，让模型能说"face 那份框要往左移 0.1"。
 * @returns {Promise<string>} 新 PNG 路径（失败退回原帧，网格是辅助不该毁主业）
 */
export async function gridFrame(frame, dir, showPresets = true) {
  const { ffmpeg } = bins();
  const out = join(dir, 'grid.png');
  const font = fontFile();
  const w = frame.width;
  const h = frame.height;
  const lines = [
    `drawbox=x=0:y=0:w=${w}:h=${h}:color=white@0.85:t=3`,
    'drawgrid=w=iw/4:h=ih/4:t=2:c=yellow@0.55',
  ];
  if (font) {
    const fs = Math.max(18, Math.round(Math.min(w, h) / 28));
    const f = font.replace(/\\/g, '/').replace(':', '\\:');
    for (let i = 1; i < 4; i += 1) {
      const fx = (w * i) / 4;
      const fy = (h * i) / 4;
      const v = (i * 0.25).toFixed(2);
      lines.push(`drawtext=fontfile='${f}':text='${v}':x=${Math.round(fx) + 6}:y=6:fontsize=${fs}:fontcolor=yellow@0.95:box=1:boxcolor=black@0.5:boxborderw=4`);
      lines.push(`drawtext=fontfile='${f}':text='${v}':x=6:y=${Math.round(fy) + 4}:fontsize=${fs}:fontcolor=yellow@0.95:box=1:boxcolor=black@0.5:boxborderw=4`);
    }

    // 竖屏（9:16 这类）不画通用参考点：PRESETS 是按 16:9 量的，竖屏下人物占满高度、
    // 横向居中，7 个位置全部错得离谱 —— 画出来只会误导。竖屏只给网格，位置全靠读刻度。
    if (showPresets && w / h > 0.8) {
      const lfs = Math.max(14, Math.round(Math.min(w, h) / 46));
      const arm = Math.max(10, Math.round(Math.min(w, h) / 30));
      for (const [nm, col] of CANDIDATE_BOXES) {
        const [rx, ry, rw, rh] = PRESETS[nm];
        const cx = Math.round((rx + rw / 2) * w);
        const cy = Math.round((ry + rh / 2) * h);
        // 中心十字，两笔
        lines.push(`drawbox=x=${cx - arm}:y=${cy}:w=${arm * 2}:h=2:color=${col}@0.85:t=fill`);
        lines.push(`drawbox=x=${cx}:y=${cy - arm}:w=2:h=${arm * 2}:color=${col}@0.85:t=fill`);
        lines.push(`drawtext=fontfile='${f}':text='${nm}':x=${cx + arm + 4}:y=${Math.max(2, cy - lfs)}:fontsize=${lfs}:fontcolor=${col}:box=1:boxcolor=black@0.72:boxborderw=3`);
      }
    }
  }
  const r = await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-i', frame.path,
    '-vf', lines.join(','),
    '-y', out,
  ], { timeoutMs: 90_000 });
  if (r.code !== 0 || !existsSync(out)) return frame.path;
  return out;
}

/**
 * 两帧差分热图 —— 把"变化"画出来，而不是画两张几乎一样的原帧。
 *
 * 为什么需要它：第一人称 / 慢节奏 / 大面积同色的素材，均匀帧宫格里每一格长得都一样，
 * 模型只能看出"头在转"这类轮廓明显的部分，看不到缓慢的周期位移。
 * 差分图把"哪里变了"直接显形，一眼就能指认动作区域。
 *
 * @returns {Promise<string|null>} 输出 png 路径
 */
export async function diffFrames(input, tA, tB, dir, name, outW = 720) {
  const { ffmpeg } = bins();
  const out = join(dir, `${name}.png`);
  const r = await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(Math.max(0, tA)), '-i', input,
    '-ss', String(Math.max(0, tB)), '-i', input,
    '-filter_complex',
    `[0:v]trim=end_frame=1,setpts=0,scale=${outW}:-2,format=gray[a];`
    + `[1:v]trim=end_frame=1,setpts=0,scale=${outW}:-2,format=gray[b];`
    // 4K 源缩到 720 后，残余差常常只差 1~3 级，固定 contrast 抬不起来（实测整张全黑、峰值 0）。
    // 先用 normalize 把实际动态范围拉满，再由 eq 加一点余量。
    + '[a][b]blend=all_mode=difference,normalize=blackpt=black:whitept=white:smoothing=0,eq=contrast=1.6:brightness=0.06[o]',
    '-map', '[o]', '-frames:v', '1', out,
  ], 60_000);
  return r.code === 0 && existsSync(out) ? out : null;
}

/**
 * 差分图里"最亮的地方"就是动作最集中的地方。
 * 缩到 8×8 灰度取峰值，避免被单个噪点带着跑。
 */
export async function diffHotspot(pngPath) {
  const { ffmpeg } = bins();
  const r = await runBuf(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-i', pngPath,
    '-vf', 'scale=8:8,format=gray', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], 30_000);
  if (r.code !== 0 || r.stdout.length < 64) return null;
  const b = r.stdout;
  let best = 0;
  let bi = 0;
  let bj = 0;
  let sum = 0;
  for (let i = 0; i < 8; i += 1) {
    for (let j = 0; j < 8; j += 1) {
      const v = b[i * 8 + j];
      sum += v;
      if (v > best) { best = v; bi = i; bj = j; }
    }
  }
  const vert = bi <= 2 ? '上' : bi >= 5 ? '下' : '中';
  const horiz = bj <= 2 ? '左' : bj >= 5 ? '右' : '中';
  const region = vert === '中' && horiz === '中'
    ? '画面正中'
    : `画面${vert}${vert === '中' ? '' : '部'}${horiz}${horiz === '中' ? '' : '侧'}`;
  // **给出 box**：只说"画面上部中"等于知道该看哪里却不告诉调用方。
  // 用 8×8 网格里亮区的重心 + 扩散范围算一个归一化框，可以直接拿去 closeup_parts。
  let wx = 0;
  let wy = 0;
  let wsum = 0;
  let minx = 8; let maxx = 0; let miny = 8; let maxy = 0;
  for (let i = 0; i < 8; i += 1) {
    for (let j = 0; j < 8; j += 1) {
      const v = b[i * 8 + j];
      if (v < Math.max(8, best * 0.45)) continue;   // 只算显著格子
      wx += j * v; wy += i * v; wsum += v;
      if (j < minx) minx = j; if (j > maxx) maxx = j;
      if (i < miny) miny = i; if (i > maxy) maxy = i;
    }
  }
  let box = null;
  if (wsum > 0) {
    const pad = 0.03;
    const x = Math.max(0, minx / 8 - pad);
    const y = Math.max(0, miny / 8 - pad);
    const w = Math.min(1 - x, (maxx - minx + 1) / 8 + pad * 2);
    const h = Math.min(1 - y, (maxy - miny + 1) / 8 + pad * 2);
    box = [round4(x), round4(y), round4(w), round4(h)];
  }
  return { peak: best, mean: Math.round(sum / 64), region, box };
}

function round4(n) { return Math.round(n * 10000) / 10000; }

/**
 * 框边断裂检测 —— **特写里最容易造出来的假结论**。
 *
 * 实测事故：3.4s 裁 `face [0.34,0.14,0.34,0.26]`，框里出现一个白色方块，被写成
 * 「贴纸/审查符号」并围绕它编了一整套叙事 —— 回全帧才发现那是**她自己的白色宽袖口**，
 * 在框左边被整齐切掉了。框内特征写得出（白、方、有描边），所以"写不出 3 项就重裁"
 * 这条判据根本不会触发。
 *
 * 判据用**分段跳变**，不是平均跳变：物体跨出框外时，边线会呈「一段 A 色 + 一段 B 色」，
 * 边界处有一个硬跳变，跳变左右两段的均值差很大。平均值会被大片平坦像素稀释 ——
 * 实测一条 199px 的边线只有一个 255 的跳变，均值只有 1.28，完全判不出来。
 *
 * @param {{path:string}} frame 原帧
 * @param {number[]} px [x,y,w,h] 像素框
 * @returns {Promise<{broken:boolean, which:string, strength:number, sides:object}|null>}
 */
/**
 * 框边断裂检测 —— **特写里最容易造出来的假结论**。
 *
 * 实测事故：3.4s 裁 `face [0.34,0.14,0.34,0.26]`，框里出现一个白色方块，被写成
 * 「贴纸/审查符号」并围绕它编了一整套叙事 —— 回全帧才发现那是**她自己的白色宽袖口**，
 * 在框左边被整齐切掉了。框内特征写得出（白、方、有描边），所以"写不出 3 项就重裁"
 * 这条判据根本不会触发。
 *
 * 判据用**分段跳变**，不是平均跳变：物体跨出框外时，边线会呈「一段 A 色 + 一段 B 色」，
 * 边界处有一个硬跳变，跳变左右两段的均值差很大。平均值会被大片平坦像素稀释 ——
 * 实测一条 199px 的边线只有一个 255 的跳变，均值只有 1.28，完全判不出来。
 *
 * @param {{path:string}} frame 原帧
 * @param {number[]} px [x,y,w,h] 像素框
 * @returns {Promise<{broken:boolean, which:string, strength:number, sides:object}|null>}
 */
export async function edgeBreak(frame, px, size = 96) {
  const { ffmpeg } = bins();
  const [x, y, w, h] = px;
  const r = await runBuf(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-i', frame.path,
    '-vf', `crop=${w}:${h}:${x}:${y},scale=${size}:${size},format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], 30_000);
  if (r.code !== 0 || r.stdout.length < size * size) return null;
  const buf = r.stdout;
  const at = (i, j) => buf[i * size + j];

  /**
   * 一条线（1px）上的分段断裂度：找最大跳变，比较左右两段的均值差。
   * 低于最小跳变（45）直接判无断裂 —— 那是噪声不是边界。
   */
  const segmentBreak = (get, n = size) => {
    let bi = 0;
    let bd = 0;
    for (let i = 1; i < n; i += 1) {
      const d = Math.abs(get(i) - get(i - 1));
      if (d > bd) {
        bd = d;
        bi = i;
      }
    }
    if (bd < 45) return 0;
    const seg = Math.max(2, Math.round(n * 0.15));
    const avg = (a, b) => {
      let s = 0;
      let c = 0;
      for (let i = Math.max(0, a); i < Math.min(n, b); i += 1) {
        s += get(i);
        c += 1;
      }
      return c ? s / c : 0;
    };
    return Math.abs(avg(bi - seg, bi) - avg(bi, bi + seg));
  };

  const sides = {
    top: segmentBreak((i) => at(0, i)),
    bottom: segmentBreak((i) => at(size - 1, i)),
    left: segmentBreak((i) => at(i, 0)),
    right: segmentBreak((i) => at(i, size - 1)),
  };
  const names = Object.keys(sides);
  let worst = '';
  let strength = 0;
  for (const k of names) {
    if (sides[k] > strength) {
      strength = sides[k];
      worst = k;
    }
  }
  return {
    broken: strength > 50,
    which: strength > 50 ? worst : '',
    strength: Math.round(strength),
    sides,
  };
}

/**
 * 裁一格、按部位比例拉到 targetH 高、烧序号标签。
 *
 * 关键：**不强塞正方形**。区域比例在 [0.55, 2.6] 内就原样保留宽度（一点不裁、
 * 一点不补边）；超出范围才在中线裁长边。这样 4 个部位同高不同宽，宫格拼起来
 * 没有黑带，像素全落在画面上。
 *
 * @returns {Promise<{path:string,width:number,height:number}|null>} 失败返回 null
 */
export async function cropCell(frame, region, targetH, index, secLabel, dir) {
  const { ffmpeg } = bins();
  const [x, y, w, h] = region.px;
  const out = join(dir, `cell-${index}.png`);
  const font = fontFile();

  const aspect = Math.min(MAX_ASPECT, Math.max(MIN_ASPECT, w / h));
  const outH = even(targetH);
  const outW = even(outH * aspect);

  const chain = [
    `crop=${w}:${h}:${x}:${y}`,
    // increase = 铺满（会有一维超出），紧接着居中裁掉 = 精确 outH×outW，无黑边
    `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${outW}:${outH}`,
  ];
  if (font) {
    const f = font.replace(/\\/g, '/').replace(':', '\\:');
    const label = `${index}  ${region.label}  ${secLabel}s`.replace(/'/g, '');
    const fs = Math.max(16, Math.round(outH / 16));
    chain.push(`drawtext=fontfile='${f}':text='${label}':x=6:y=6:fontsize=${fs}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=5`);
    chain.push(`drawbox=x=0:y=0:w=${outW}:h=${outH}:color=white@0.5:t=2`);
  }
  const r = await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-i', frame.path,
    '-vf', chain.join(','),
    '-y', out,
  ], { timeoutMs: 90_000 });
  if (r.code !== 0 || !existsSync(out)) return null;
  const size = await pngSize(out);
  return { path: out, width: size.width, height: size.height };
}

/**
 * 把若干**同高不同宽**的 PNG 拼成宫格。
 * @param {string[]} cells 路径（顺序即排列顺序）
 * @param {number} cols
 * @param {string} outPath
 * @returns {Promise<{path:string,width:number,height:number}|null>}
 */
export async function stack(cells, cols, outPath) {
  if (cells.length === 0) return null;
  if (cells.length === 1) return { path: cells[0], ...(await pngSize(cells[0])) };
  const { ffmpeg } = bins();
  const sizes = await Promise.all(cells.map((c) => pngSize(c)));
  const rowH = Math.max(...sizes.map((s) => s.height));
  const layout = [];
  for (let i = 0; i < cells.length; i += 1) {
    const row = Math.floor(i / cols);
    let x = 0;
    for (let j = row * cols; j < i; j += 1) x += sizes[j].width;
    // 行内挨着排；同一行高度已统一（cropCell 保证同 targetH）
    layout.push(`${x}_${row * rowH}`);
  }
  const args = ['-hide_banner', '-loglevel', 'error'];
  for (const c of cells) args.push('-i', c);
  // 总宽/总高兜底：格宽按比例走，行宽可能远超预期（一条 2.6 比例的横条 × 3 列就 4000px），
  // 这里等比缩到最后一张上，不然一次工具结果就是几百万像素
  const rows = Math.ceil(cells.length / cols);
  let totalW = 0;
  for (let r = 0; r < rows; r += 1) {
    let w = 0;
    for (let j = r * cols; j < Math.min((r + 1) * cols, cells.length); j += 1) w += sizes[j].width;
    totalW = Math.max(totalW, w);
  }
  const totalH = rowH * rows;
  const fit = Math.min(1, STACK_MAX_W / totalW, STACK_MAX_H / totalH);
  const filter = `${cells.map((_, i) => `[${i}:v]`).join('')}`
    + `xstack=inputs=${cells.length}:layout=${layout.join('|')}:fill=black`
    + (fit < 1 ? `,scale=${even(totalW * fit)}:${even(totalH * fit)}` : '')
    + '[o]';
  args.push('-filter_complex', filter, '-map', '[o]', '-y', outPath);
  const r = await run(ffmpeg, args, { timeoutMs: 180_000 });
  if (r.code !== 0 || !existsSync(outPath)) {
    throw new Error(`宫格合成失败：${(r.stderr || '').trim().slice(0, 300)}`);
  }
  return { path: outPath, ...(await pngSize(outPath)) };
}

/** 格数 → 列数与单格高度（总图控制在 1600 见方内，避免一次吃掉几千 token）。 */
export function layoutFor(count, preferCols) {
  const cols = preferCols && preferCols > 0 ? Math.min(preferCols, count) : defaultCols(count);
  const rows = Math.ceil(count / cols);
  const cap = 1600;
  // 高度同时受"行数"和"列数×最小宽高比"约束：竖条格子多的时候不能还按格高给满
  const cell = even(Math.min(560, Math.floor(cap / Math.max(1, rows)), Math.floor(cap / (cols * MIN_ASPECT))));
  return { cols, rows, cell };
}

function defaultCols(n) {
  if (n <= 1) return 1;
  // 3 格排一行：2 列会变成「2+1」，第二行空两格，等于白烧一张图的面积
  if (n <= 3) return n;
  if (n <= 4) return 2;
  if (n <= 9) return 3;
  return 4;
}

/** 精读档位 → 每张图上最多几格。满精度 4 格，每降一级 +1 上限。 */
export function cellCap(detail) {
  // 原文：「一张截图最多 4-6，满精度 4，每降 1 级增加一个最大上限」
  // detail 5 → 4 格，4 → 5，3 → 6，再降也不超过 6（上限区间就是 4~6）。
  const d = Math.min(5, Math.max(1, Number(detail) || 5));
  return [0, 6, 6, 6, 5, 4][d];
}

export async function savePng(buf, path) {
  await writeFile(path, buf);
  return path;
}

export { round };
