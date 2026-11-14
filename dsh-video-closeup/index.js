/**
 * dsh-video-closeup — 视频精阅。按固定四阶段走，**工具只当眼睛和记事本**：
 *
 *   一 画风      closeup_style   开头随机 1 帧 + 结尾左右 2 帧合成 → 只看画风，写一句预估
 *   二 关键帧    closeup_parts   ①四分（构图/人物/背景/特效）②锚点判重 ③挑部位 ④单独一轮精读（裁剪打标拼图）
 *   三 平均帧    closeup_scan    低阈值均匀帧（默认平均帧）+ 每格差分数字 → 逐格写
 *                                `XX秒:视角，在干什么，有什么变化`
 *   四 合并      closeup_ledger op:conclude   五条轨迹 + 七问 → 推测「发生了什么 / 讲了什么」
 *
 * 测量归工具（closeup_motion 的差分热图与相位也是测量），判断归模型：
 * 画风是什么、角色之没出现过、哪个部位值得精读、背景是静止还是循环、
 * 谁先动、讲了什么 —— 一律不给结论词，只给数字和材料。
 *
 * 图片一律走宿主的 attachments（saveImage）—— 它们要真的进上下文被看见。
 */

import { readFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { probe, clock, round } from './lib/bin.js';
import {
  grab, gridFrame, resolveRegion, cropCell, stack, layoutFor, cellCap, edgeBreak,
  diffFrames, diffHotspot, tempDir, cleanup, PRESETS,
} from './lib/frame.js';
import { samplePoints, diffSeries, cutPoints, frameSequence, partSeries } from './lib/scan.js';
import { load, merge, summarise, coverage, reset, ledgerDir, nameMatches, parseSrt } from './lib/ledger.js';
import { PARTS, PART_TOTAL, canonKey } from './lib/parts.js';
import { conclude } from './lib/report.js';

export const name = 'dsh-video-closeup';
export const inject = ['tools'];

/* ---- 加载诊断 ----  loader 层失败在应用里没有日志出口，落盘排查。默认关。 */
function diag(line) {
  if (!process.env.DSH_CLOSEUP_DEBUG) return;
  try {
    appendFileSync(join(tmpdir(), 'dsh-video-closeup-load.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch { /* 诊断本身不该成为新的失败点 */ }
}

diag('module imported');

/* ------------------------------------------------------------------ 宿主胶水 */

/** cordis 的 ctx 是 Proxy，没 inject 的服务直接抛 —— `?.` 挡不住异常。 */
function serviceOf(ctx, n) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const v = ctx.get(n);
      if (v) return v;
    }
  } catch { /* 没注册 */ }
  try {
    return ctx[n] ?? null;
  } catch {
    return null;
  }
}

async function attach(ctx, pngPath, pngBuf, fileName) {
  const attachments = serviceOf(ctx, 'attachments');
  const saveImage = attachments?.saveImage;
  if (typeof saveImage !== 'function') {
    throw new Error('这个 DSH 构建没有 attachments 服务，图无法进入上下文。请升级 DSH。');
  }
  const data = pngBuf ?? (await readFile(pngPath));
  return saveImage.call(attachments, { data: await data, mediaType: 'image/png', name: fileName });
}

function imageBlocks(refs) {
  return refs.filter(Boolean).map((attachment) => ({ type: 'image', attachment }));
}

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function rawPath(input) {
  const s = String(input || '').trim();
  if (!s) throw new Error('缺少 input（视频路径）');
  return s.replace(/^["']|["']$/g, '');
}

/* ================================================================== 一 画风帧 */

/**
 * 原文【一】：「在开头部分随机，结尾左右截图然后合成，打好标记」——只看画风。
 *
 * 开头随机取一帧（避开 0 秒的黑幕/厂标）；结尾取**相邻两帧**合成在同一张图上，
 * 用来核对片尾有没有换画风（片尾常压字幕条，也常在切镜中途）。
 * 工具只负责取样与打标；「当前画风预估为 xxx」由模型写完存进档案。
 */
async function runStyle(ctx, args) {
  const input = rawPath(args.input);
  const info = await probe(input);
  const dur = info.duration || 0;
  if (!(dur > 0.5)) throw new Error('读不到时长，无法取画风帧');

  const headAt = round(num(args.head, 0) > 0 ? num(args.head, 0) : dur * (0.03 + Math.random() * 0.07), 2);
  const tailA = round(Math.max(0.2, dur * 0.94), 2);
  const tailB = round(Math.max(0.3, dur - 0.12), 2);
  const points = [headAt, tailA, tailB].filter((v, i, a) => a.indexOf(v) === i && v < dur);

  const dir = await tempDir('style');
  const refs = [];
  try {
    const lay = layoutFor(points.length);
    const cells = [];
    for (let i = 0; i < points.length; i += 1) {
      const f = await grab(input, points[i], dir, `st-${i}`);
      const cell = await cropCell(f, resolveRegion('full', f), lay.cell, i + 1, points[i].toFixed(1), dir);
      if (cell) cells.push(cell.path);
    }
    const sheet = await stack(cells, lay.cols, `${dir}/style-sheet.png`);
    if (sheet) refs.push(await attach(ctx, null, await readFile(sheet.path), 'closeup-style.png'));
    await merge(input, {
      style: {
        sampled: points,
        duration: dur,
        resolution: info.width && info.height ? `${info.width}x${info.height}` : null,
        fps: info.fps,
      },
    });
  } finally {
    await cleanup(dir);
  }

  const text = [
    `## 画风帧：开头随机 1 格 + 结尾左右 2 格（合成在一张图上）`,
    '',
    `图：**左 = 开头随机 ${points[0]?.toFixed(1)}s**｜**中 = 片尾左 ${tailA}s**｜**右 = 片尾右 ${tailB}s**（${clock(dur)} 全长）`,
    '',
    '**只看画风，不看人物、不看剧情。**这一步的结论决定后面把细节往「写实」还是「风格化」判。',
    '',
    '看完写**一句**，存进档案：',
    '```',
    'closeup_ledger({ input, op:"write", style:{ estimate:"当前画风预估为：<一句话>" } })',
    '```',
    '可以顺带写判据（描边/配色/光照/质感），但**必须落到那一句预估**上。',
    '片尾两格与开头画风不一致 → 这条片不是单一画风，在 estimate 里注明（开头是 A、片尾是 B）。',
  ].join('\n');

  return { text, images: refs };
}

/* ================================================================== 二 关键帧 */

/**
 * P1-4 前后帧对照：一张静止帧回答不了"这东西是挥过去的还是常驻的"。
 * 取 at−0.3 / at / at+0.3 三张全帧并排，成本一张图。
 */
async function runTrace(ctx, input, args) {
  const t = num(args.at, -1);
  if (!(t >= 0)) throw new Error('trace:true 需要 at（第几秒），例如 { at: 3.4, trace: true }');
  const info = await probe(input);
  const dur = info.duration || t + 1;
  const dir = await tempDir('trace');
  const want = [['前 0.3s', t - 0.3], ['当秒', t], ['后 0.3s', t + 0.3]];
  try {
    const shots = [];
    const marks = [];
    for (const [label, tt] of want) {
      const at = Math.max(0, Math.min(dur - 0.04, tt));
      const f = await grab(input, at, dir, `t${Math.round(at * 100)}`);
      if (f) { shots.push(f.path); marks.push([label, at]); }
    }
    if (shots.length === 0) throw new Error('三张都没抽出来，检查源文件或时间点是否越界');
    const sheet = await stack(shots, 3, join(dir, 'trace.png'));
    const images = [];
    if (sheet) images.push(await attach(ctx, null, await readFile(sheet.path), 'closeup-trace.png'));
    const lines = [`## 前后帧对照 @${round(t, 2)}s（左=前 0.3s｜中=当秒｜右=后 0.3s）`, ''];
    for (const [label, at] of marks) lines.push(`- ${label}：${round(at, 2)}s`);
    lines.push('');
    lines.push('**看什么**：三格之间同一个物体是否挪了位置、亮了、转了向。');
    lines.push('- 位置/朝向明显变化 → 它在动，是动作的一部分，不是常驻物');
    lines.push('- 三格几乎一样 → 常驻，可能是贴纸、装饰、遮挡或水印');
    lines.push('');
    lines.push('判完把结论写进 events 的 `act` 或 `mark`，不要只在对话里说。');
    return { text: lines.join('\n'), images };
  } finally {
    await cleanup(dir);
  }
}

function parseRegions(args) {
  const list = args.regions;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map((r) => r);
}

/**
 * 原文【二】：①大致判断有什么（构图/人物/背景/特效四分）→ ②人物锚点+判重
 * → ③截图展示了哪些部位 → ④部位精读（单独一轮，裁剪打标拼图，满精度 4 格）。
 *
 * 不给 regions 时只做 ①–③：全帧 + 4×4 网格 + 参考十字，让模型能开口报 box。
 * **不给自动定位**：部位在哪由模型看着网格说，工具只按 box 裁。
 */
async function runParts(ctx, args) {
  const input = rawPath(args.input);
  if (args.trace) return runTrace(ctx, input, args);

  const regions = parseRegions(args);
  const regionAts = regions
    ? [...new Set(regions.map((r) => Number(r?.at)).filter((n) => Number.isFinite(n)))]
    : [];
  const at = num(args.at, NaN);
  const ats = Array.isArray(args.ats) && args.ats.length
    ? args.ats.map(Number).filter((n) => Number.isFinite(n))
    : (Number.isFinite(at) ? [at] : regionAts);
  if (ats.length === 0) throw new Error('缺少时间点：给 at（单秒）、ats（多个秒数），或让 regions 每项带 at');

  const detail = Math.min(5, Math.max(1, num(args.detail, 5)));
  const cap = cellCap(detail);
  const maxSheets = 3;

  // 本片的部位账：还没读过哪些，直接写在返回里 —— 让人知道下一步该裁什么，
  // 而不是"裁了 8 个部位就以为读完了"。
  let covHint = '';
  try {
    const cov = await coverage(input);
    const keys = cov.partKeys || [];
    const unread = PARTS.filter((x) => !keys.includes(x.key)).map((x) => x.zh[0]);
    covHint = `本片部位覆盖 ${keys.length}/19（下限 ${cov.needParts}）`
      + (keys.length >= cov.needParts ? '，已达标' : (unread.length ? `；还没读过：${unread.join(' / ')}` : ''));
  } catch { /* 档案读不到不影响这一轮 */ }

  const dir = await tempDir('parts');
  const images = [];
  const catalogue = [];
  let note = '';

  try {
    if (!regions) {
      // —— ①–③：全帧 + 网格，回答"有什么 / 谁 / 露了哪些部位"
      const probed = [];
      for (const t of ats.slice(0, maxSheets)) {
        const f = await grab(input, t, dir, `g-${t}`);
        const grid = await gridFrame(f, dir);
        images.push(await attach(ctx, null, await readFile(grid), `closeup-grid-${t}s.png`));
        catalogue.push({ kind: 'grid', at: t, size: `${f.width}x${f.height}`, file: grid });
        probed.push(f);
      }
      const portrait = probed.length > 0 && probed[0].width / probed[0].height < 0.8;
      note = [
        '## 阶段二·① 先大致判断这一帧有什么 —— 构图 / 人物 / 背景 / 特效 四分',
        '',
        `上面是 ${ats.slice(0, maxSheets).join('s / ')}s 的**原帧**，叠了 4×4 网格（黄线 = 0.25 / 0.50 / 0.75）。`,
        ...(portrait
          ? ['**竖屏不画参考点**（参考位置按 16:9 量的，竖屏全错），位置只读网格刻度。']
          : ['另有 7 个**参考中心**（head/face/torso/hands/waist/legs/feet，画的是十字不是框）——'
            + '它们是 16:9 的通用位置，不是检测结果，只用来估计"偏了多少"。']),
        '',
        '四分写进 `frames`（这一帧写一次，后面所有阶段复用）：',
        '```',
        'closeup_ledger({ input, op:"write", frames:[{ at:<秒>, composition:"<画面怎么摆>", people:[{ who:"<名字>", box:[x,y,w,h], parts:["露出的部位"] }], bg:{ box:[x,y,w,h], what:"<是什么>" }, fx:null }] })',
        '```',
        '',
        '**构图（`composition`）先量这几项**，它是后面所有"这画面在说什么"的地基：',
        '- 主体在哪：正中 / 三分交点 / 偏一侧 / 贴边 / 被挤出画；横向占几分之几',
        '- 切在哪：头顶 / 下巴 / 胸 / 腰 / 髋 / 膝 / 脚踝 / 全身入画',
        '- 前后景：前景有没有遮挡（谁挡住谁）、背景有没有纵深',
        '- 留白在哪一侧：人物朝向那侧 / 背向那侧',
        '- 视线与动作线：谁看谁、动势往画面哪个方向去',
        '',
        '**四边检查**（上/下/左/右各 10%）：有没有被切断的人体？**底缘 15% 最高危** —— POV 的另一个人常在这。',
        '',
        '### ② 人物：锚点 → 判重',
        '',
        '每个角色先定**锚点**（**发色 / 发型（分缝、刘海走向）/ 瞳色 / 瞳孔造型（形状、花纹、高光样式）/ 服饰 / 痣** 之类稳定特征），再和档案比：',
        '- **之前出现过** → 只写 `XX秒:角色不变`，**跳过建立形象流程**',
        '- **没出现过** → 走 ③④，读完后写 `XX秒:建立人物形象`，下一行写 `人物素体外貌：…`',
        '',
        '查已有档案：`closeup_ledger({ input, op:"get" })`（caste 里每个人的锚点都在）。',
        '',
        '### ③ 这一帧展示了哪些部位 —— 决定要精读什么',
        '',
        '| 部位 | 精读提示词（括号内即必写项） |',
        '|---|---|',
        ...PARTS.map((p) => `| ${p.zh.join(' / ')} | ${p.hint} |`),
        '',
        '只选**看得见的**；被头发遮住一半的照样选，写的时候注明遮了多少。看不到的不要选。',
        '',
        '### ④ 写 box（原点左上，0~1）→ 再调一次，**单独一轮**精读',
        '',
        `\`closeup_parts({ input, at: ${ats[0]}, regions: [{ name:"脸部", box:[x,y,w,h] }, …] })\``,
        '**每帧现看现写**：构图一变，上一帧的框就指到别的东西上。多秒用 `{ at: 2, name, box }` 每项带自己的秒；'
        + '确认几秒构图完全一致才写 `reuse:true`。',
        `预设名只是起点：${Object.keys(PRESETS).filter((k) => k !== 'full').join(' / ')}。`,
        `本档 detail=${detail} → 每张图最多 ${cap} 格，超了分批出图（最多 ${maxSheets} 张）。`,
        '',
        ...(covHint ? [`**${covHint}**`] : []),
      ].join('\n');
      return { text: note, images };
    }

    // —— ④ 精读态：裁剪 + 放大 + 打 XX 秒标 + 拼图
    const hasOwnAt = regions.some((r) => r && typeof r === 'object' && Number.isFinite(Number(r.at)));
    if (ats.length > 1 && !hasOwnAt && args.reuse !== true) {
      throw new Error(
        `ats 有 ${ats.length} 个时间点，但 regions 里没有一项带 at —— 一组 box 套多秒会裁到错的地方。\n`
        + '两种正确写法：\n'
        + '  · 每项带自己的秒数：regions: [{ at: 2, name:"脸部", box:[...] }, { at: 8, name:"脸部", box:[...] }]\n'
        + '  · 确认这几秒构图一致，显式声明：加 reuse: true\n'
        + '不确定构图是否一致 → 先不带 regions 调一次，看每个秒的网格帧。',
      );
    }

    const groups = new Map();
    for (const r of regions) {
      const own = Number.isFinite(Number(r?.at)) ? Number(r.at) : ats[0];
      if (!groups.has(own)) groups.set(own, []);
      groups.get(own).push(r);
    }

    const batches = [];
    for (const [t, list] of groups) {
      for (let i = 0; i < list.length; i += cap) batches.push({ at: t, slice: list.slice(i, i + cap) });
    }
    if (batches.length > maxSheets) {
      note = `\n> ⚠️ 需要 ${batches.length} 张图，只出前 ${maxSheets} 张。把 regions 拆小、或把 detail 降到 ${Math.max(1, detail - 2)} 再调一次。`;
    }
    const use = batches.slice(0, maxSheets);
    const coveredRows = [];
    for (let b = 0; b < use.length; b += 1) {
      const { at: t, slice } = use[b];
      const f = await grab(input, t, dir, `p-${t}-${b}`);
      const lay = layoutFor(slice.length);
      const resolved = slice.map((r) => resolveRegion(r, f));
      const cells = [];
      const edges = [];
      for (let i = 0; i < resolved.length; i += 1) {
        const cell = await cropCell(f, resolved[i], lay.cell, i + 1, t.toFixed(1), dir);
        edges.push(await edgeBreak(f, resolved[i].px).catch(() => null));
        if (cell) cells.push(cell.path);
      }
      if (cells.length === 0) continue;
      const sheet = await stack(cells, lay.cols, `${dir}/parts-${b}.png`);
      if (!sheet) continue;
      images.push(await attach(ctx, null, await readFile(sheet.path), `closeup-parts-${t}s-${b + 1}.png`));
      for (let i = 0; i < resolved.length; i += 1) {
        catalogue.push({
          n: i + 1, at: t, name: resolved[i].label, box: resolved[i].px, sheet: b + 1,
          frame: `${f.width}x${f.height}`, edge: edges[i] || null,
        });
      }
      coveredRows.push({ at: t, parts: resolved.map((r) => r.label), boxes: Object.fromEntries(resolved.map((r) => [r.label, r.px])) });
    }
    if (coveredRows.length > 0) {
      try {
        await merge(input, { covered: coveredRows });
      } catch { /* 记账失败不该毁掉这一轮的图 */ }
    }
  } finally {
    await cleanup(dir);
  }

  const lines = [];
  lines.push(`## 阶段二·④ 部位精读 @${ats.map((t) => `${t}s`).join(' / ')}（detail=${detail}，每图 ≤${cap} 格）`);
  lines.push('');
  lines.push('格内左上角写着 `序号  部位名  秒数`，与本表一一对应：');
  lines.push('');
  lines.push('| # | 图 | 秒 | 部位 | 像素框 (x,y,w,h) | 框边 |');
  lines.push('|---|---|---|---|---|---|');
  for (const c of catalogue) {
    if (c.kind === 'grid') continue;
    const eb = c.edge?.broken ? `切断 ${c.edge.which} 边 ${c.edge.strength}` : '—';
    lines.push(`| ${c.n} | ${c.sheet} | ${c.at} | ${c.name} | ${c.box.join(', ')} | ${eb} |`);
  }
  lines.push('');
  const brokenCells = catalogue.filter((c) => c.kind !== 'grid' && c.edge?.broken);
  if (brokenCells.length > 0) {
    lines.push('### 这些框的边上有内容被切断');
    lines.push('');
    for (const c of brokenCells) lines.push(`- **${c.n} ${c.name}**（${c.edge.which} 边切断 ${c.edge.strength}）`);
    lines.push('');
    lines.push('分两种：**本体延续**（发/衣摆/手脚伸出框外）→ 正常裁切；**说不出来源** → 回全帧（不带 regions）追溯，不许在特写里命名。');
    lines.push('**这句是提示不是结论**：真跨框的白袖口和被框切到的白发，在颜色形状上没有区别 —— 工具分不开，得你看。');
    lines.push('');
  }
  const cutNames = [...new Set(catalogue.filter((c) => c.kind !== 'grid').map((c) => c.name))];
  const checklists = checklistsFor(cutNames);
  if (checklists.length > 0) {
    lines.push('### 你这次裁到的部位 → 每项都要写');
    lines.push('');
    for (const c of checklists) lines.push(`- **${c.name}**：${c.items}`);
    lines.push('');
  }
  lines.push('**这一轮只做一件事：逐格写具体特征。** 按上面的必写项逐项填；写不出 3 项 = 框裁错了，回上一步改 box 重裁：');
  lines.push('```');
  for (const c of catalogue.filter((x) => x.kind !== 'grid').slice(0, 4)) {
    lines.push(`${c.n} ${c.name} @${c.at}s: <按必写项逐项填>；神态/状态<一句>`);
  }
  if (catalogue.filter((x) => x.kind !== 'grid').length > 4) lines.push('…');
  lines.push('```');
  lines.push('');
  lines.push('**裁出来不是那个部位 = 该部位在这一帧不可见**（被遮挡/出画）。写"不可见（被 X 遮住）"，别硬编。');
  lines.push('写完合并进人物档案（格式按原文：时间戳一行，素体外貌写在下面）：');
  lines.push('```');
  lines.push('closeup_ledger({ input, op:"write", caste:[{ name:"<角色名>", anchor:["…"], firstSeen:<秒>, at:<秒>, kind:"建立形象", appearance:"人物素体外貌：…", parts:{ 脸部:"…", 手部:"…" } }] })');
  lines.push('```');
  lines.push('同一角色下次出场只写 `XX秒:角色不变`，不要重复建档。');
  if (covHint) lines.push('', `**${covHint}**`);
  if (note) lines.push(note);

  return { text: lines.join('\n'), images };
}

/* 按实际裁过的部位名查必写项（查不到就不猜）。 */
function checklistsFor(names) {
  const out = [];
  for (const raw of names) {
    const k = canonKey(raw);
    const p = k ? PARTS.find((x) => x.key === k) : null;
    if (!p) continue;
    if (out.some((o) => o.name === p.zh[0])) continue;
    out.push({ name: p.zh[0], items: p.hint });
  }
  return out;
}

/* ================================================================== 三 测量 */

/**
 * 动作热图 + 部位级相位。**纯测量**：峰值、热点 box、质心位移、滞后帧数。
 * 用于"均匀帧全都长得一样、看不出在动"的素材（POV / 慢节奏 / 大片同色）。
 */
async function runMotion(ctx, args) {
  const input = rawPath(args.input);
  const info = await probe(input);
  const dur = info.duration || 0;

  // ── 部位级时序：给 1~3 个 box，返回质心位移序列 + 相位差
  if (Array.isArray(args.box) && args.box.length >= 1) {
    const from = Math.max(0, num(args.from, 0));
    const to = Math.min(dur || from + 10, num(args.to, dur || from + 10));
    const boxes = [args.box, ...(Array.isArray(args.compare) ? (Array.isArray(args.compare[0]) ? args.compare : [args.compare]) : [])]
      .filter((b) => Array.isArray(b) && b.length === 4)
      .map((b) => b.map(Number));
    if (boxes.length === 0) throw new Error('box 必须是 [x,y,w,h]（0~1 归一化）');
    const dir = await tempDir('series');
    try {
      const r = await partSeries(input, from, to, boxes, dir, num(args.frames, 18));
      if (r.series.length === 0) throw new Error('抽帧失败，检查时间区间');
      const secPerFrame = r.fps ? 1 / r.fps : 0;
      const lines = [`## 部位级时序：${from}s ~ ${to}s，${r.frames} 帧（${r.fps} fps，每帧 ${secPerFrame.toFixed(3)}s）`, ''];
      const span = (arr) => (arr.length ? Math.max(...arr) - Math.min(...arr) : 0);
      const amps = r.series.map((sr) => Math.max(span(sr.cx), span(sr.cy)));
      lines.push('| 区域 | box | 位移幅度(px) | cx 序列（前 12 帧） | cy 序列 |');
      lines.push('|---|---|---|---|---|');
      r.series.forEach((sr, i) => {
        lines.push(`| ${i === 0 ? 'A' : i === 1 ? 'B' : `C${i}`} | [${sr.box.join(', ')}] | ${amps[i].toFixed(2)} | ${sr.cx.slice(0, 12).join(' ')} | ${sr.cy.slice(0, 12).join(' ')} |`);
      });
      const weak = amps.map((a, i) => (a < 1.2 ? (i === 0 ? 'A' : 'B') : null)).filter(Boolean);
      if (weak.length > 0) {
        lines.push('');
        lines.push(`⚠ **${weak.join('/')} 的位移幅度 <1.2px（192 宽图上的 0.6%）—— 那块基本没动，下面的相位差是噪声，不要当结论。**`);
        lines.push('换个真正在动的区域，或把时间窗收窄到动作发生的那几秒。');
      }
      if (r.lag) {
        const L = r.lag;
        lines.push('');
        if (Math.abs(L.sec) < 0.04) {
          lines.push(`**相位：A 与 B 同步**（差 ${L.frames} 帧 × ${secPerFrame.toFixed(3)}s ≈ ${L.sec}s）。`);
        } else {
          const leader = L.frames > 0 ? 'B' : 'A';
          const follower = L.frames > 0 ? 'A' : 'B';
          lines.push(`**相位：${leader} 领先 ${follower} ${Math.abs(L.frames)} 帧 × ${secPerFrame.toFixed(3)}s = ${Math.abs(L.sec)}s**`);
          lines.push(`→ ${follower} 比 ${leader} 晚动。是"被带动"还是"自己发力更晚"，由你结合动作判断。`);
        }
        lines.push('');
        lines.push('用法：A 设成髋/躯干、B 设成胸或臀，看谁领先。');
      } else {
        lines.push('');
        lines.push('只给了一个 box —— 补齐 `compare` 才能算相位差。');
      }
      return { text: lines.join('\n'), images: [] };
    } finally {
      await cleanup(dir);
    }
  }

  // ── 差分热图
  if (!dur) throw new Error('读不到时长，无法切分时段');
  const from = Math.max(0, num(args.from, 0));
  const to = Math.min(dur, num(args.to, dur) || dur);
  const frames = Math.min(12, Math.max(2, Math.round(num(args.frames, 8))));
  const span = Math.max(0.5, to - from);
  const step = span / frames;
  const dir = await tempDir('motion');
  try {
    const shots = [];
    const rows = [];
    for (let i = 0; i < frames; i += 1) {
      const tA = round(from + i * step, 2);
      const tB = round(Math.min(to - 0.04, tA + Math.max(0.25, step * 0.45)), 2);
      if (tB <= tA) continue;
      const p = await diffFrames(input, tA, tB, dir, `d${i}`);
      if (!p) continue;
      const hot = await diffHotspot(p);
      shots.push(p);
      rows.push({ i: shots.length, tA, tB, hot });
    }
    if (shots.length === 0) throw new Error('差分图没生成出来，检查时间范围是否越界');
    const cols = shots.length <= 4 ? 2 : 4;
    const sheet = await stack(shots, cols, join(dir, 'motion.png'));
    const images = [];
    if (sheet) images.push(await attach(ctx, null, await readFile(sheet.path), 'closeup-motion.png'));

    const lines = [
      `## 动作热图：${round(from, 1)}s ~ ${round(to, 1)}s，共 ${shots.length} 段`,
      '',
      '每格是**这一段内两帧的差**，提亮过：**白色 = 这里动过，黑 = 这里没动**。',
      '',
      '| # | 时段 | 峰 | 区域 | box（可直接喂 closeup_parts） |',
      '|---|---|---|---|---|',
    ];
    for (const r of rows) {
      const h = r.hot;
      lines.push(`| ${r.i} | ${r.tA}s→${r.tB}s | ${h ? h.peak : '—'} | ${h ? h.region : '—'} | ${h?.box ? `[${h.box.join(', ')}]` : '—'} |`);
    }
    const top = rows.slice().sort((x, y) => (y.hot?.peak ?? 0) - (x.hot?.peak ?? 0))[0];
    if (top?.hot?.box) {
      lines.push('');
      lines.push(`峰最高的是 ${top.tA}s→${top.tB}s —— 直接看那一块：\`closeup_parts({ input, at: ${top.tA}, regions: [{ name:"热点", box:[${top.hot.box.join(',')}] }] })\``);
    }
    lines.push('');
    const regions = [...new Set(rows.map((r) => r.hot?.region).filter(Boolean))];
    const peaks = rows.map((r) => r.hot?.peak ?? 0);
    lines.push(`峰值 ${Math.min(...(peaks.length ? peaks : [0]))}~${Math.max(0, ...peaks)}，主区域 ${regions.length} 种：${regions.join(' / ')}。全黑格 = 那段确实静止。`);
    lines.push('**看起来一样 ≠ 没动作**：缓慢位移在宫格里不可见。把看到的东西写进 events（act 与 change）。');
    return { text: lines.join('\n'), images };
  } finally {
    await cleanup(dir);
  }
}

/* ================================================================== 三 均匀帧 */

/**
 * 原文【0】【三】：**触发阈值低的平均截图**，均匀取样、不等切镜。
 *
 * 每格附四个数字：帧差（全帧）、边缘差、中心差、直方图距离 —— 都是测量值。
 * 「背景静止 / 循环 / 在变」由模型自己判（判据：边缘 vs 中心、直方图是否动）。
 * 档案里已有台词时，每格顺带打印这一格时间段内说的话（原文第 1 行：配合带时间轴的字幕）。
 */
async function runScan(ctx, args) {
  const input = rawPath(args.input);
  const info = await probe(input);
  const dur = info.duration || 0;
  const from = Math.max(0, num(args.from, 0));
  const to = Math.min(dur || from + 60, num(args.to, dur || from + 60));
  if (to <= from) throw new Error(`区间不对：from=${from} to=${to}`);

  const maxFrames = Math.min(48, Math.max(2, num(args.maxFrames, 24)));
  const span = to - from;
  const step = num(args.step, 0) > 0 ? num(args.step, 0) : Math.max(0.2, span / (maxFrames - 1));
  // 末点在 to 上会抽到黑帧（to 常等于片长，最后那一瞬可能已经是黑场）——剔掉贴边的采样点
  const points = samplePoints(from, to, step, maxFrames).filter((t) => t < to - 0.05);
  if (points.length === 0) points.push(from);
  const avg = Math.max(0, Math.round(num(args.avg, 3)));

  const dir = await tempDir('scan');
  const images = [];
  const mapRows = [];
  const zoomRows = [];
  let series = [];
  try {
    series = await diffSeries(input, from, to, step).catch(() => []);
    const { files } = await frameSequence(input, from, to, step, dir, num(args.height, 300), avg);
    if (files.length > 0) {
      const cols = files.length <= 4 ? 2 : files.length <= 9 ? 3 : 4;
      const sheet = await stack(files, cols, `${dir}/scan-sheet.png`);
      if (sheet) images.push(await attach(ctx, null, await readFile(sheet.path), 'closeup-scan.png'));
    }

    // **自动放大热点**：帧差最大的几格，把变化区域裁出来放大成一格。
    // 为什么必须有：宫格每格只有 ~300px 高，角落里的手爪/舌头/液体只有几十像素，
    // 模型看得见"整体没变"却看不见"这里在动"（实战漏读的直接原因）。
    const zoomTop = Math.min(4, Math.max(0, Math.round(num(args.zoom, 3))));
    if (zoomTop > 0) {
      const picks = series
        .filter((s) => s.diffAll != null)
        .sort((a, b) => b.diffAll - a.diffAll)
        .slice(0, zoomTop);
      const cells = [];
      const lay = layoutFor(Math.max(1, picks.length));
      for (let i = 0; i < picks.length; i += 1) {
        const at = picks[i].at;
        const tA = round(Math.max(from, at - 0.4), 2);
        const p = await diffFrames(input, tA, at, dir, `z${i}`);
        if (!p) continue;
        const hot = await diffHotspot(p);
        if (!hot || !hot.box) continue;
        const f = await grab(input, at, dir, `zf${i}`);
        const cell = await cropCell(f, resolveRegion({ name: `热点${i + 1}`, box: hot.box }, f), lay.cell, i + 1, at.toFixed(1), dir);
        if (!cell) continue;
        cells.push(cell.path);
        zoomRows.push({ n: cells.length, at, peak: hot.peak, box: hot.box });
      }
      if (cells.length > 0) {
        const zs = await stack(cells, cells.length <= 2 ? 2 : 3, `${dir}/scan-zoom.png`);
        if (zs) images.push(await attach(ctx, null, await readFile(zs.path), 'closeup-scan-zoom.png'));
      }
    }
    if (args.map) {
      const mf = Math.min(8, Math.max(2, Math.round(num(args.mapFrames, 6))));
      const mstep = span / mf;
      const shots = [];
      for (let i = 0; i < mf; i += 1) {
        const tA = round(from + i * mstep, 2);
        const tB = round(Math.min(to - 0.04, tA + Math.max(0.25, mstep * 0.45)), 2);
        if (tB <= tA) continue;
        const pp = await diffFrames(input, tA, tB, dir, `m${i}`);
        if (!pp) continue;
        const hot = await diffHotspot(pp);
        shots.push(pp);
        mapRows.push({ tA, tB, hot });
      }
      if (shots.length > 0) {
        const msheet = await stack(shots, shots.length <= 4 ? 2 : 4, `${dir}/scan-map.png`);
        if (msheet) images.push(await attach(ctx, null, await readFile(msheet.path), 'closeup-scan-map.png'));
      }
    }
  } finally {
    await cleanup(dir);
  }

  const cuts = cutPoints(series);
  const cutSet = new Set(cuts.map((c) => round(c, 2)));
  const byAt = new Map(series.map((s) => [round(s.at, 2), s]));
  const rows = points.map((t, i) => {
    const s = byAt.get(round(t, 2)) || series[i] || { diffAll: null, diffEdge: null, diffCore: null, histDiff: null };
    return { i: i + 1, at: t, change: s.diffAll, edge: s.diffEdge, core: s.diffCore, hist: s.histDiff };
  });

  // 台词：按格的时间段取（原文第 1 行「配合带时间轴的字幕」）
  let transcript = [];
  try {
    const l = await load(input);
    transcript = Array.isArray(l.transcript) ? l.transcript : [];
  } catch { /* 没档案就没有台词，不影响出图 */ }
  const tLines = rows.map((r) => {
    const win = transcript.filter((x) => Number(x.at) >= r.at - 0.001 && Number(x.at) < r.at + step);
    return win.map((x) => x.text).join(' / ');
  });

  await merge(input, { covered: points.map((at) => ({ at, parts: ['scan'] })) });

  const lines = [];
  lines.push(`## 均匀帧（平均帧 ${avg} 窗）：${clock(from)} ~ ${clock(to)}，每 ${round(step, 2)}s 一格，共 ${rows.length} 格`);
  lines.push('');
  lines.push('**全是测量值，不是结论**：帧差 = 这一格与上一格的整体变化；边缘差 = 画面外圈（背景带）；'
    + '中心差 = 中间区域（主体）。判背景时看**边缘与中心谁大、直方图有没有动**。');
  lines.push('');
  if (span > 20 && step > 1.0) {
    lines.push(`> ⚠ **跨度 ${round(span, 1)}s、步长 ${round(step, 2)}s**：短于 ${round(step, 1)}s 的事件会整段落在两格之间`
      + '（实测漏过 1 秒级的「拔出 / 注种」镜头）。长片请按 **15–20s 分窗**、step 0.5–0.8 再扫一遍。');
    lines.push('');
  }
  if (cuts.length > 0) {
    lines.push(`**构图突变区间（右端）：${cuts.map((c) => `${c}s`).join(' / ')}** —— 标记是区间（这一格 vs 上一格），不是"这一秒就是切点"；`
      + '区间后第一帧的 box 要重写。');
    lines.push('');
  }
  if (mapRows.length > 0) {
    const peaks = mapRows.map((r) => r.hot?.peak ?? 0);
    const regions = [...new Set(mapRows.map((r) => r.hot?.region).filter(Boolean))];
    lines.push(`**差分图**（白=动过）：峰值 ${Math.min(...(peaks.length ? peaks : [0]))}~${Math.max(0, ...peaks)}，主区域 ${regions.join('/') || '—'}。`);
    lines.push('');
  }
  if (zoomRows.length > 0) {
    lines.push('**自动放大热点**（帧差最大的几格，把变化区裁出来放大 —— 角落里的手爪/舌头/液体在这里才看得见）：');
    lines.push('');
    lines.push('| # | 秒 | 峰 | box（可直接喂 closeup_parts） |');
    lines.push('|---|---|---|---|');
    for (const z of zoomRows) {
      lines.push(`| ${z.n} | ${z.at}s | ${z.peak} | [${z.box.join(', ')}] |`);
    }
    const top = zoomRows[0];
    lines.push('');
    lines.push(`放大格已在上面的图里；要单独再放大某一格：\`closeup_parts({ input, at: ${top.at}, regions: [{ name:"热点", box:[${top.box.join(',')}] }] })\``);
    lines.push('');
  }
  lines.push('| # | 秒 | 帧差 | 边缘差 | 中心差 | 直方图 | 构图切换 |' + (transcript.length ? ' 台词 |' : ''));
  lines.push('|---|---|---|---|---|---|---|' + (transcript.length ? '---|' : ''));
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    let mark = '';
    if (cutSet.has(round(r.at, 2))) mark = i > 0 ? `⟂ ${rows[i - 1].at}→${r.at} 之间` : '⟂ 起点';
    const cell = `| ${r.i} | ${r.at}s | ${r.i === 1 ? '首帧' : (r.change ?? '—')} | ${r.edge ?? '—'} | ${r.core ?? '—'} | ${r.hist ?? '—'} | ${mark} |`;
    lines.push(transcript.length ? `${cell} ${tLines[i] ? tLines[i].slice(0, 80) : ''} |` : cell);
  }
  lines.push('');
  lines.push('## 分两步写：先答"哪里动了"，再答"画面是什么样"');
  lines.push('');
  lines.push('**两步不能换序。** 先看变化、再看画面 —— 反过来，眼睛会被人脸粘住，把"手伸过来"写成"贴在一起"。');
  lines.push('');
  lines.push('### 第一步 · 位移清单（每格一行，先填完再往下）');
  lines.push('');
  lines.push('| 格 | 秒 | 动了哪块（九宫格） | 怎么动（方向 / 幅度 / 快慢） | 归谁 |');
  lines.push('|---|---|---|---|---|');
  lines.push('| 2 | 2.9s | 左上 | 向左下移约 1/5 格宽，慢 | 她的手 |');
  lines.push('| 3 | 5.7s | 右下 + 中部 | 中部整体上抬，快 | 他的髋 |');
  lines.push('');
  lines.push('定位用九宫格：**左上 / 上中 / 右上 / 左中 / 正中 / 右中 / 左下 / 中下 / 右下**。'
    + '自动放大热点给的 box（`[x,y,w,h]`）可以直接换算成格子，写进这一列。');
  lines.push('');
  lines.push('数字这样用（全是测量值，判读权在你）：');
  lines.push('- **帧差大** → 整幅都变了：多半是切镜，或主体大幅移动');
  lines.push('- **边缘差 > 中心差** → 外圈在动：背景变化，或机位在移');
  lines.push('- **中心差 > 边缘差** → 中间在动：主体在动');
  lines.push('- **直方图动了** → 亮度/色调整体变了：曝光、闪光、换底、叠化');
  lines.push('- **三样都很小、但你看着不一样** → 是局部小面积运动，去放大热点那一格里找');
  lines.push('');
  lines.push('**"没动"也要写**：`位移：无`。一格不写位移，第二步就会把这一格当成静态，漏掉慢速的小动作。');
  lines.push('');
  lines.push('### 第二步 · 逐格五维（构图 / 人物 / 背景 / 特效 / 机位）');
  lines.push('');
  lines.push('**每格都写，一格不漏**（抽样等于丢剧情）。五个维度全部写入：');
  lines.push('1. **构图**（`composition`）：主体在画面哪、占几分之几、被切在哪（头顶/下巴/腰/髋/膝/脚踝/全身）、'
    + '前景挡了什么、留白在哪一侧、视线和动作线朝哪。**写位置，不写形容词。**');
  lines.push('2. **人物**：动作（`act`，必填，不许拿神态顶替）/ 神态（`mood`，写**递进**：比上一格变了什么）/ 身姿（`pose`）');
  lines.push('3. **背景**：先读"有什么"，再看"变了什么" → `bg:"背景不变（<是什么>)"` 或 `bg:"背景变化：…"`');
  lines.push('   循环背景（飘雪/流水/粒子/旋转）→ 记一次"同一背景在循环"，后面写"不变"，笔墨给动作与神态');
  lines.push('4. **特效**：只看变化 —— 颜色、形态 → `fx`');
  lines.push('5. **机位**（`view` + `shot`）：');
  lines.push('   - `view` **只放短标签**（`近景·俯拍背面` / `全景·平视` / `POV`），同一机位的后续格子写 `"同"`，**切镜后重写**；'
    + '混进注解会让"换没换机位"判不出来');
  lines.push('   - `shot` **写作者为什么这么摆**：这个位置把观众放在哪、让他看到什么、藏起什么。'
    + '只在换机位那一格写，没换写 `"同"`');
  lines.push('');
  lines.push('样例：');
  lines.push('```');
  lines.push('0.0s  shift:"无（首帧）"  composition:"两人占中 2/3，全身入画，头顶留 1/5，前景无遮挡"');
  lines.push('      view:"近景·平视正面"  shot:"平视正面：观众与她同层，直接看脸"');
  lines.push('      who:[{name:"她", act:"四肢跪伏撑地、头抬起看镜头", mood:"眼大睁直视、舌外伸", pose:"背线下凹"},');
  lines.push('           {name:"他", act:"跪在她身后，两手各执她一只手腕向后拉", mood:"—", pose:"膝部着地"}]');
  lines.push('      bg:"背景不变（暗色房间、石板地）"  fx:"—"');
  lines.push('2.5s  shift:"左上：他的手从她手腕移到腰侧，向右下移约 1/4 格；中部：她的背线下压，慢"');
  lines.push('      composition:"她占中 1/2，髋部被下缘切掉；他只剩手臂入画，前景无遮挡"');
  lines.push('      view:"同"  shot:"同"');
  lines.push('      who:[{name:"她", act:"头仍抬着", mood:"眼睑下垂 1/3~1/2、视线偏下（比上一格低）", pose:"—"},');
  lines.push('           {name:"他", act:"松手改按她腰侧，身体前压、髋向前送", mood:"—", pose:"—"}]');
  lines.push('      bg:"背景不变"  fx:"—"');
  lines.push('```');
  lines.push('**每个人物都要写 act，包括被动那一方**（"被推着前移/被拉起/手撑地承受"也是动作）；写成"—"等于把人写成背景。');
  lines.push('**先扫画面四边**：另一个人的身体常在底缘（POV 尤其）。四边都确认过，才能写"画外"。');
  lines.push('');
  lines.push('写入（`shift` 是第一步那张表里的那一行）：');
  lines.push('```');
  lines.push('closeup_ledger({ input, op:"write", events:[{ at:0, shift:"", composition:"", view:"", shot:"", who:[{name:"",act:"",mood:"",pose:""}], bg:"", fx:"", event:"" }] })');
  lines.push('```');
  if (to < (dur || to + 1) - 0.5) {
    lines.push(`还有没看的：下一段 \`closeup_scan({ input, from: ${round(to, 2)} })\`。`);
  } else {
    lines.push('这一段看完了。全部格子写完，再单独调 `closeup_ledger({ input, op:"conclude" })` 做第四阶段推测。');
  }
  lines.push('看不清某一格 → `closeup_parts({ input, at:<秒>, regions:["脸部","手部"] })` 放大；看不出在动 → 加 `map:true`。');

  return { text: lines.join('\n'), images };
}

/* ================================================================== 四 档案 */

async function runLedger(ctx, args) {
  const input = rawPath(args.input);
  const op = String(args.op || 'get');
  const dir = await ledgerDir(input);

  if (op === 'reset') {
    await reset(input);
    return { text: `已清空档案：${dir}`, images: [] };
  }

  if (op === 'conclude') {
    const l = await load(input);
    const cov = await coverage(input);
    return { text: conclude(l, cov), images: [] };
  }

  if (op === 'write') {
    const patch = {};
    if (args.style && typeof args.style === 'object') patch.style = args.style;
    if (Array.isArray(args.caste) && args.caste.length) patch.caste = args.caste;
    if (Array.isArray(args.timeline) && args.timeline.length) patch.timeline = args.timeline;
    if (Array.isArray(args.covered) && args.covered.length) patch.covered = args.covered;
    if (Array.isArray(args.events) && args.events.length) patch.events = args.events;
    if (Array.isArray(args.frames) && args.frames.length) patch.frames = args.frames;
    if (typeof args.transcript === 'string' && args.transcript.trim()) {
      try {
        patch.transcript = parseSrt(await readFile(args.transcript.trim(), 'utf8'));
      } catch (e) {
        throw new Error(`读不了字幕文件：${args.transcript.trim()}（${e?.message ?? e}）`);
      }
    }
    if (Array.isArray(args.transcript) && args.transcript.length) patch.transcript = args.transcript;
    if (Object.keys(patch).length === 0) {
      throw new Error('write 至少要给 style / caste / frames / events / timeline / covered / transcript 之一');
    }
    const r = await merge(input, patch);
    const s = await summarise(input);
    return {
      text: [
        `已写入：${r.written.join(', ')}`,
        `档案目录：${r.dir}`,
        `现在：画风=${s.style?.estimate ?? '未填'}｜人物 ${s.casteCount} 个（${s.casteNames.join(' / ') || '—'}）｜事件 ${s.eventsCount} 格｜台词 ${s.transcriptCount} 行`,
        coverageLine(s.coverage),
        ...(r.warnings || []).map((w) => `⚠️ ${w}`),
      ].join('\n'),
      images: [],
    };
  }

  // get
  const s = await summarise(input);
  if (!s.exists) return { text: `还没有档案（${dir}）。先跑 closeup_style 定画风。`, images: [] };
  const full = await load(input);
  const clip = (v, n) => {
    const t = typeof v === 'string' ? v : JSON.stringify(v);
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };
  const lines = [`## 档案 ${dir}`, '', `**${s.style?.estimate ?? '当前画风预估为：未填'}**`];
  lines.push('');
  lines.push(coverageLine(s.coverage));
  if (s.coverage.gaps && s.coverage.gaps.length > 0) {
    lines.push('');
    lines.push(`> ⚠️ **还没精读的区间：${s.coverage.gaps.map((g) => `${g.from}s~${g.to}s`).join(' / ')}** —— 出叙事结论之前先补。`);
  }
  lines.push('');
  lines.push(`### 人物 ${s.casteCount} 个（按秒，格式照原文）`);
  for (const c of full.caste) {
    lines.push(`- **${c.name}**｜首次 ${c.firstSeen ?? '?'}s${c.anchor ? `｜锚点：${clip(c.anchor, 160)}` : ''}`);
    const ents = Array.isArray(c.entries) ? c.entries.slice().sort((a, b) => Number(a.at) - Number(b.at)) : [];
    for (const e of ents) {
      const kind = e.kind === '建立形象' ? '建立人物形象' : (e.kind || '记录');
      lines.push(`    ${e.at}s:${kind}`);
      if (e.text) lines.push(`          ${clip(e.text, 400)}`);
    }
    if (c.parts && typeof c.parts === 'object') {
      for (const [k, v] of Object.entries(c.parts)) lines.push(`    ${k}：${clip(v, 300)}`);
    }
  }
  const knownList = (full.caste || []).map((c) => String(c.name || '').trim()).filter(Boolean);
  const seenNames = new Set();
  for (const ev of (full.events || [])) {
    for (const w of (Array.isArray(ev.who) ? ev.who : [])) {
      const nm = String(w?.name || '').trim();
      if (nm && !/画外|镜头外|off-screen|offscreen/i.test(nm) && !knownList.some((k) => nameMatches(nm, k))) seenNames.add(nm);
    }
  }
  if (seenNames.size > 0) {
    lines.push('');
    lines.push(`  ⚠️ 出场但**未建档**：${[...seenNames].join(' / ')} —— 回第二阶段补锚点+部位，否则事件里的 who 咬不上档案`);
  }
  lines.push('');
  lines.push(`### 事件 ${s.eventsCount} 格（\`XX秒:视角，在干什么，有什么变化\`）`);
  for (const ev of (full.events || []).slice(0, 40)) {
    const who = Array.isArray(ev.who)
      ? ev.who.map((w) => `${w.name || '?'}〔${[w.act ? `动作:${w.act}` : '', w.mood && w.mood !== '—' ? `神态:${w.mood}` : '', w.pose && w.pose !== '—' ? `身姿:${w.pose}` : ''].filter(Boolean).join('｜') || '—'}〕`).join(' ')
      : (ev.figure || '');
    lines.push(`  ${ev.at}s:${ev.view || '—'}，${who}，${ev.change || '—'}`);
    const tail = [];
    if (ev.bg) tail.push(`bg:${clip(ev.bg, 120)}`);
    if (ev.fx) tail.push(`fx:${clip(ev.fx, 80)}`);
    if (ev.event) tail.push(`**事件:${clip(ev.event, 160)}**`);
    if (Array.isArray(ev.mark) && ev.mark.length) tail.push(`mark:${clip(ev.mark, 100)}`);
    if (tail.length) lines.push(`       ${tail.join('｜')}`);
  }
  if ((full.events || []).length > 40) lines.push(`  …还有 ${full.events.length - 40} 格`);
  lines.push('');
  lines.push(`### 时间轴 ${s.timelineCount} 条${s.timelineSpan ? `（${s.timelineSpan[0]}s ~ ${s.timelineSpan[1]}s）` : ''}`);
  for (const t of full.timeline.slice(0, 40)) {
    if (t && typeof t === 'object') {
      const bits = [];
      if (t.event) bits.push(`事件:${t.event}`);
      if (t.state) bits.push(`状态:${t.state}`);
      if (t.verdict) bits.push(`判断:${t.verdict}`);
      lines.push(`  ${t.at}s｜${clip(bits.join('｜') || JSON.stringify(t), 300)}`);
    } else {
      lines.push(`  ${t}s｜${clip(t, 300)}`);
    }
  }
  if (full.timeline.length > 40) lines.push(`  …还有 ${full.timeline.length - 40} 条`);
  if ((full.transcript || []).length) {
    lines.push('');
    lines.push(`### 台词 ${full.transcript.length} 行（前 20）`);
    for (const ln of full.transcript.slice(0, 20)) lines.push(`  ${ln.at}s「${clip(ln.text, 120)}」`);
  }
  return { text: lines.join('\n'), images: [] };
}

/**
 * 覆盖率一行话。**两级，不能混**：
 *   read = 裁过部位（出叙事结论的门槛）
 *   seen = 看过全帧（只代表"不用重复抽帧"）
 */
function coverageLine(cov) {
  if (!cov) return '覆盖率：未知';
  const dur = cov.duration ? `片长 ${round(cov.duration, 1)}s` : '片长未知';
  const read = cov.read || [];
  const seen = cov.seen || [];
  const seenNote = seen.length ? `另抽帧 ${seen.length} 点 —— 看过全帧，**不计入精读覆盖**` : '';
  if (read.length === 0) {
    return `覆盖率（精读）：**一个部位都还没裁过**（${dur}${seen.length ? `；已抽帧 ${seen.length} 点` : ''}）`;
  }
  const why = cov.hint?.why ? `，阈值 ${cov.gapSec}s 来自 ${cov.hint.why}` : '';
  const head = `覆盖率（精读）：已裁 ${read.length} 个时间点 ${read.map((c) => `${c}s`).join('/')}（${dur}，判定阈值 ${cov.gapSec}s${why}）`;
  const labels = (cov.partLabels || []).map((p) => p.zh);
  const partLine = labels.length
    ? `
**已覆盖部位 ${labels.length}/${cov.partTotal ?? 19}**：${labels.join(' / ')}（下限 ${cov.needParts}）`
      + (cov.partShort > 0 ? ` ⚠ **还差 ${cov.partShort} 个** —— 只读少数部位不算读完这一片` : '')
    : `
**已覆盖部位 0/${cov.partTotal ?? 19}** ⚠ 一个部位都没裁过`;
  const tail = seenNote ? `；${seenNote}` : '';
  if (cov.gaps === null) return `${head}${partLine}；不知道片长，算不出未精读区间${tail}`;
  if (cov.gaps.length === 0) return `${head}${partLine}；**时间点覆盖全片**${tail}`;
  return `${head}${partLine}
**未精读时间** ${cov.gaps.map((g) => `${g.from}s~${g.to}s`).join(' / ')}${tail}`;
}

/* ================================================================== 规程（免费） */

const MD_URL = new URL('./METHODOLOGY.md', import.meta.url);

function splitH2(md) {
  const parts = [];
  let cur = { title: '', body: [] };
  let fence = false;   // 代码块里的 `## xxx` 是输出模板，不是章节
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && /^##\s+/.test(line) && !/^###/.test(line)) {
      parts.push(cur);
      cur = { title: line.replace(/^##\s+/, '').trim(), body: [line] };
    } else {
      cur.body.push(line);
    }
  }
  parts.push(cur);
  return parts.filter((p) => p.title || p.body.join('').trim());
}

const HELP_ALIAS = {
  when: ['适用条件'],
  order: ['四个阶段', '三层各管什么'],
  style: ['一 画风'],
  parts: ['二 关键帧'],
  scan: ['三 多平均帧'],
  events: ['三 多平均帧', '数据模型'],
  timeline: ['四 合并'],
  interp: ['四 合并', '六个解读'],
  model: ['数据模型'],
  check: ['硬性规则'],
  cost: ['成本'],
  miss: ['易漏点'],
  out: ['输出模板'],
};

const KNO_URL = new URL('./KNOWLEDGE.md', import.meta.url);

/** 别名 → 章名。章名里带编号，用编号前缀就能命中（"9 接触状态"）。 */
const KNO_ALIAS = {
  shot: ['1 景别'],
  size: ['1 景别'],
  angle: ['2 机位角度'],
  composition: ['3 构图'],
  frame: ['3 构图'],
  move: ['4 运镜'],
  camera: ['4 运镜'],
  cut: ['5 剪辑'],
  edit: ['5 剪辑'],
  light: ['6 光与色'],
  color: ['6 光与色'],
  pov: ['7 主观镜头'],
  subject: ['7 主观镜头'],
  genre: ['8 类型语法'],
  grammar: ['8 类型语法'],
  contact: ['9 接触状态'],
  state: ['10 身体与表情'],
  expression: ['10 身体与表情'],
  au: ['11 动作单元'],
  facs: ['11 动作单元'],
  id: ['12 辨识'],
  who: ['12 辨识'],
  tag: ['13 标签'],
  tags: ['13 标签'],
  miss: ['14 常见误读'],
  write: ['15 写法'],
};

/**
 * 解读资料库：整合阶段卡在哪一问，就查哪一章。
 * **只读文件、不判断** —— 它给的是解释框架，具体判读仍由模型落到秒上。
 */
async function runKnowledge(args) {
  let md;
  try {
    md = await readFile(KNO_URL, 'utf8');
  } catch (e) {
    return { text: `读不到资料库：${KNO_URL.pathname}（${e?.message ?? e}）` };
  }
  const topic = String(args.topic || 'all').trim().toLowerCase();
  const sections = splitH2(md);
  if (!topic || topic === 'all') return { text: md };
  const keys = [topic, ...(KNO_ALIAS[topic] || [])];
  const hit = sections.filter((s) => keys.some((k) => s.title.toLowerCase().includes(k)));
  if (hit.length === 0) {
    return {
      text: [
        `没有匹配「${topic}」的章节。可用：`,
        ...sections.filter((s) => s.title).map((s) => `  - ${s.title}`),
        '',
        '或 topic=all 取全文（约 300 行，只在需要通读时用）。',
      ].join('\n'),
    };
  }
  return { text: hit.map((s) => s.body.join('\n').trim()).join('\n\n---\n\n') };
}

async function runHelp(args) {
  let md;
  try {
    md = await readFile(MD_URL, 'utf8');
  } catch (e) {
    return { text: `读不到规程文件：${MD_URL.pathname}（${e?.message ?? e}）` };
  }
  const topic = String(args.topic || 'all').trim().toLowerCase();
  const sections = splitH2(md);
  if (!topic || topic === 'all' || topic === 'method') return { text: md };
  const keys = [topic, ...(HELP_ALIAS[topic] || [])];
  const hit = sections.filter((s) => keys.some((k) => s.title.toLowerCase().includes(k)));
  if (hit.length === 0) {
    return {
      text: [
        `没有匹配「${topic}」的章节。可用：`,
        ...sections.filter((s) => s.title).map((s) => `  - ${s.title}`),
        '',
        '或 topic=all 取全文。',
      ].join('\n'),
    };
  }
  return { text: hit.map((s) => s.body.join('\n').trim()).join('\n\n---\n\n') };
}

/* ================================================================== 注册 */

/* output.schema 走**严格 JSON Schema**：required 只能写在 object 层，
 * 属性里写 required:true 会让整个 fiber failed（工具一个都不注册）。 */
const OUT_TEXT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', description: 'Text part of the result (index, table, next-step template).' },
  },
  required: ['text'],
};
const OUT_IMAGES = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', description: 'Text part of the result (index, table, next-step template).' },
    images: { type: 'array', items: { type: 'object' }, description: 'Attachment refs; rendered as image blocks.' },
  },
  required: ['text', 'images'],
};

const IN_INPUT = { type: 'string', required: true, description: 'Video path (absolute) or http(s) link already downloaded locally.' };

export function apply(ctx) {
  try {
    diag('apply entered');
    const dispose = mount(ctx);
    diag('apply mounted');
    return dispose;
  } catch (e) {
    diag(`apply threw: ${e?.stack || e}`);
    throw e;
  }
}

function mount(ctx) {
  const disposers = [];
  const register = (def) => {
    disposers.push(ctx.effect(() => ctx.tools.register(def), `${name}: ${def.name}`));
  };

  register({
    name: 'closeup_help',
    description: '**Read this before the first closeup call.** The four-stage procedure for closeup_*: '
      + 'stage 一 style, 二 key frames (four-part split 构图/人物/背景/特效 → anchor/dedup → part selection → '
      + 'separate close-reading round), 三 averaged uniform frames (step 1 shift list, step 2 five dimensions '
      + '构图/人物/背景/特效/机位), 四 merge & infer (seven trajectories + six readings + seven questions + transcript). '
      + 'Includes the three-layer split (read one frame / read between frames / infer), the 19-part prompt table, '
      + 'hard rules and the cost table. Free — no image tokens.',
    parameters: {
      topic: { type: 'string', description: 'Section to fetch (default all = the whole procedure).' },
    },
    output: { schema: OUT_TEXT, render: (_a, v) => [{ type: 'text', text: v.text }] },
    timeoutMs: 10_000,
    isConcurrencySafe() { return true; },
    async execute(args) { return runHelp(args || {}); },
  });

  register({
    name: 'closeup_knowledge',
    description: '解读资料库（免费，0 图）。**整合阶段卡在哪一问，就查哪一章**，查完回 conclude 答题。\n'
      + '章节：1 景别 / 2 机位角度 / 3 构图 / 4 运镜 / 5 剪辑 / 6 光与色 / 7 主观镜头 / '
      + '8 类型语法（成人向段落与镜头分配）/ 9 接触状态六档（判插入必查）/ 10 身体与表情状态 / '
      + '11 动作单元 FACS / 12 辨识 / 13 标签体系 / 14 常见误读 / 15 写法。\n'
      + 'topic 可给编号或别名（shot|angle|composition|move|cut|light|pov|genre|contact|state|au|id|tag|miss|write）；省略 = 全文。',
    parameters: {
      topic: { type: 'string', description: 'Chapter number or alias (shot / angle / composition / move / cut / light / pov / genre / contact / state / au / id / tag / miss / write). Omit = whole book.' },
    },
    output: { schema: OUT_TEXT, render: (_a, v) => [{ type: 'text', text: v.text }] },
    timeoutMs: 10_000,
    isConcurrencySafe() { return true; },
    async execute(args) { return runKnowledge(args || {}); },
  });

  register({
    name: 'closeup_style',
    description: 'Stage 一 — art style only. One image: a random frame near the head on the left, and two '
      + 'adjacent tail frames composited on the right (to check whether the ending changes style). '
      + 'Look ONLY at style; write one line into the ledger: `当前画风预估为：…` '
      + '(`closeup_ledger({ input, op:"write", style:{ estimate:"…" } })`).',
    parameters: {
      input: IN_INPUT,
      head: { type: 'number', description: 'Head sample position in seconds. Omit = random inside 3%-12% of the video.' },
    },
    output: { schema: OUT_IMAGES, render: (_a, v) => [...imageBlocks(v.images), { type: 'text', text: v.text }] },
    timeoutMs: 180_000,
    async execute(args) { return runStyle(ctx, args || {}); },
  });

  register({
    name: 'closeup_parts',
    description: 'Stage 二 — key-frame precise description, in two calls.\n'
      + '(1) WITHOUT `regions`: full frame + 4x4 grid + reference crosses. Answer ① what is in the frame '
      + '(people / background / effects — write into `frames`), ② anchor + dedup per character '
      + '(`XX秒:角色不变` for a known one), ③ which of the 19 body parts are visible.\n'
      + '(2) WITH `regions` (name + box from the grid): crops each part, labels it with its second, and '
      + 'packs at most 4 cells per image at full precision (one more cell per tier down). '
      + 'This is the **separate close-reading round** — describe every cell part by part; if you cannot '
      + 'name 3 features, the box was wrong. Then merge into the character archive.\n'
      + 'Boxes are YOURS: the tool does not auto-locate body parts. `trace:true` returns at-0.3/at/at+0.3 full frames.',
    parameters: {
      input: IN_INPUT,
      at: { type: 'number', description: 'Second to read. Use `ats` to read several seconds in one call.' },
      trace: { type: 'boolean', description: 'Return the FULL frame at at-0.3 / at / at+0.3 s side by side, no cropping. Use it to decide whether something is moving or static.' },
      ats: { type: 'array', items: { type: 'number' }, description: 'Several seconds at once (max 3 sheets worth).' },
      regions: {
        type: 'array',
        description: 'Regions to crop: preset name ("face"), or [x,y,w,h] normalised, or {name, box:[x,y,w,h]}. '
          + 'Omit to get the gridded frame instead.',
        items: { type: 'json' },
      },
      detail: { type: 'integer', description: 'Precision tier 1-5 (default 5). 5 = max 4 cells per image, each tier down adds one cell.' },
      reuse: { type: 'boolean', description: 'Declare that one set of boxes applies to several seconds. Default refuses: a box taken from another second crops the wrong thing.' },
    },
    output: { schema: OUT_IMAGES, render: (_a, v) => [...imageBlocks(v.images), { type: 'text', text: v.text }] },
    timeoutMs: 240_000,
    async execute(args) { return runParts(ctx, args || {}); },
  });

  register({
    name: 'closeup_scan',
    description: 'Stage 三 — low-threshold averaged uniform frames (does not wait for cuts). One image plus '
      + 'per-cell NUMBERS: frame delta, edge band delta, centre delta, histogram distance, cut intervals. '
      + 'No verdicts — you judge still / looping / changing from the numbers. If the ledger already has a '
      + 'transcript, each cell also shows what is said during its time span.\n'
      + 'Then write one line per cell in the original order: view / act-mood-pose / background (what it has, '
      + 'then what changed) / effects (colour, form) → `XX秒:视角，在干什么，有什么变化`. '
      + 'Loop with `from` until every second is covered.',
    parameters: {
      input: IN_INPUT,
      from: { type: 'number', description: 'Start second (default 0).' },
      to: { type: 'number', description: 'End second (default whole file).' },
      step: { type: 'number', description: 'Seconds between frames. Omit = derived from maxFrames.' },
      maxFrames: { type: 'integer', description: 'Frame cap 2-48 (default 24).' },
      height: { type: 'integer', description: 'Per-cell height in px (default 300). Raise for small text.' },
      map: { type: 'boolean', description: 'Also render a diff heat map (white = moved) in the same call.' },
      mapFrames: { type: 'integer', description: 'Diff-map slices when map:true (2-8, default 6).' },
      avg: { type: 'integer', description: 'Averaged-frame window (default 3, 0 = off, max 9). The design calls for averaged captures.' },
      zoom: { type: 'integer', description: 'Auto-zoom the N hottest cells (default 3, 0 = off, max 4). Each is a crop of the diff hotspot at that second — this is how small-area motion (a claw in the corner, a tongue, fluid) becomes visible; a 300px grid cell cannot show it.' },
    },
    output: { schema: OUT_IMAGES, render: (_a, v) => [...imageBlocks(v.images), { type: 'text', text: v.text }] },
    timeoutMs: 240_000,
    async execute(args) { return runScan(ctx, args || {}); },
  });

  register({
    name: 'closeup_motion',
    description: 'Measurement only. Diff heat map (white = moved) for footage where uniform frames all look '
      + 'the same, plus hotspot box per slice; or, with `box` + `compare`, per-region centroid displacement '
      + 'and phase lag (who moves first, by how many frames). No verdicts — the numbers are for your judgement.',
    parameters: {
      input: IN_INPUT,
      box: { type: 'json', description: '部位级时序：给 [x,y,w,h]（0~1），返回该区域多帧的质心位移序列。配合 compare 可算相位差。' },
      compare: { type: 'json', description: '第二个区域 [x,y,w,h]；给出后会算两个区域的相位差。' },
      from: { type: 'number', description: 'Start second (default 0).' },
      to: { type: 'number', description: 'End second (default whole file).' },
      frames: { type: 'integer', description: 'Number of slices 2-12 (default 8).' },
    },
    output: { schema: OUT_IMAGES, render: (_a, v) => [...imageBlocks(v.images), { type: 'text', text: v.text }] },
    timeoutMs: 240_000,
    async execute(args) { return runMotion(ctx, args || {}); },
  });

  register({
    name: 'closeup_ledger',
    description: 'Per-video archive next to the file (`.closeup/<name>-<fingerprint>/`), indexed by second. '
      + 'op=get reads (style estimate / cast entries / events / timeline / coverage), op=write merges '
      + '(style replaces; caste merges by name with per-second entries; events / timeline / frames / covered '
      + 'merge by second; transcript accepts an SRT path or [{at,text}]), op=reset wipes, '
      + 'op=conclude runs stage 四: five trajectories (what people do / what the background does / how the '
      + 'camera changes / how effects change / what the person herself goes through) + the seven questions '
      + 'you must answer — inference, not a recap. It stops and asks for the transcript first when missing.\n'
      + 'Answers must be **dense and evidence-bearing**: every claim carries a second number or frame delta, '
      + 'each question written as 判断 / 依据 / 反证 / 边界. Length is not capped — a short answer is a failed pass. '
      + 'Never embed local images with Markdown (`![](C:\\...)` fails to load); use [[play:absolute-path]] or give seconds only.',
    parameters: {
      input: IN_INPUT,
      op: { type: 'string', description: 'get | write | reset | conclude (default get).' },
      style: { type: 'json', description: 'write: { estimate:"当前画风预估为：…" }' },
      caste: { type: 'json', description: 'write: [{ name, anchor:["…"], firstSeen, at, kind:"建立形象", appearance:"人物素体外貌：…", parts:{ "脸部":"…", "手部":"…" } }] — characters only (face + body + can act). '
        + 'anchor = 稳定识别特征：发色 / 发型（分缝、刘海走向）/ 瞳色 / 瞳孔造型（形状、花纹、高光）/ 服饰 / 痣。'
        + 'Background symbols → bg, effects → fx, overlays → mark.' },
      frames: { type: 'json', description: 'write: [{ at, composition, people:[{who,box,parts}], bg:{box,what}, fx:{box,what}|null }] — stage 二 ① four-part split. composition = how the frame is arranged (subject position / share of frame / where it is cut / foreground / empty side / sight lines).' },
      events: { type: 'json', description: 'write: [{ at, shift, composition, view, shot, who:[{name,act,mood,pose}], bg, fx, event, mark }] — stage 三 per-cell. '
        + 'shift = what moved and where (nine-grid cell + direction + who); composition = frame arrangement; '
        + 'view = short shot label only (近景·俯拍); shot = why the camera sits there / what it shows and hides; '
        + 'act required; bg = "背景不变(…)" or "背景变化：…".' },
      timeline: { type: 'json', description: 'write: [{ at, event, state, verdict }] — stage 四 narrative index.' },
      covered: { type: 'json', description: 'write: [{ at, parts:["脸部"] }] — closeup_parts records this automatically; use it to patch gaps.' },
      transcript: { type: 'json', description: 'write: SRT file path (string) or [{at,text}]. Feeds the per-cell transcript in closeup_scan and the stage-四 inference.' },
    },
    output: { schema: OUT_IMAGES, render: (_a, v) => [...imageBlocks(v.images), { type: 'text', text: v.text }] },
    timeoutMs: 30_000,
    async execute(args) { return runLedger(ctx, args || {}); },
  });

  return () => {
    for (const d of disposers.reverse()) {
      try { d?.(); } catch { /* 卸载时单个失败不该挡住其余 */ }
    }
  };
}
