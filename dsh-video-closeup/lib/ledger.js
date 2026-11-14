/**
 * ledger.js — 逐视频档案。分镜看完就忘是这个流程最大的浪费：
 * 第二轮再问"这个角色之前出现过吗"，模型只能重新看图。
 *
 * 落盘位置：**视频同目录** `./.closeup/<文件名>-<指纹>/`，跟着素材走，
 * 换机器/挪盘都不散；指纹取文件大小+mtime，素材换了就自动另起一份，
 * 不会把旧档案接到新视频上。
 *
 * `covered.json` 是覆盖率账本：每次成功精读一个时间点就记一条。
 * 它的唯一目的是**在出结论之前把漏读的区间报出来** —— 实测栽过：
 * 10 秒片子只读了 0~6 秒，后半段的构图没看，却对全片下了叙事结论。
 */

import { readFile, writeFile, mkdir, stat, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, basename, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { canonKey, zhOf, PART_TOTAL } from './parts.js';

const FILES = {
  style: 'style.json',
  caste: 'caste.json',
  timeline: 'timeline.json',
  covered: 'covered.json',
  events: 'events.json',
  transcript: 'transcript.json',
  hint: 'hint.json',
  frames: 'frames.json',
};

function round(n, p = 2) {
  const f = 10 ** p;
  return Math.round(n * f) / f;
}

/**
 * 角色名归一化 + 宽松匹配。
 *
 * events 写 `"Gwen"`、caste 写 `"Gwen（格温·灵罗娃娃）"` 是同一个角色 ——
 * 精确匹配会把它们判成两个人，然后每次都误报「出场但未建档」，校验就废了。
 * 规则：去括号补充、去分隔符、小写；再做双向包含，但**短名不做包含判断**
 * （否则单字名会匹配一切）。
 */
export function normaliseName(s) {
  return String(s ?? '')
    .replace(/[（(【\[].*?[)）】\]]/g, '')
    .replace(/[\s·・_\-—:：,，.。]/g, '')
    .toLowerCase();
}

export function nameMatches(a, b) {
  const x = normaliseName(a);
  const y = normaliseName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
  return shorter.length >= 2 && longer.includes(shorter);
}

/** 视频路径 → 档案目录（不创建）。 */
export async function ledgerDir(input) {
  let st;
  try {
    st = await stat(input);
  } catch {
    st = { size: 0, mtimeMs: 0 };
  }
  const fp = createHash('sha1').update(`${input}|${st.size}|${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 8);
  const stem = basename(input, extname(input)).replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 48);
  return join(dirname(input), '.closeup', `${stem}-${fp}`);
}

async function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 读整份档案。
 * @returns {Promise<{dir:string, style:object|null, caste:array, timeline:array, covered:array}>}
 */
export async function load(input) {
  const dir = await ledgerDir(input);
  return {
    dir,
    style: await readJson(join(dir, FILES.style), null),
    caste: await readJson(join(dir, FILES.caste), []),
    timeline: await readJson(join(dir, FILES.timeline), []),
    covered: await readJson(join(dir, FILES.covered), []),
    events: await readJson(join(dir, FILES.events), []),
    frames: await readJson(join(dir, FILES.frames), []),
    transcript: await readJson(join(dir, FILES.transcript), []),
  };
}

/**
 * 解析 SRT → [{at, text}]。
 *
 * 原文第一行就写着「以第几秒进行，**配合带时间轴的字幕**」，最后一步又要求
 * 「加上时间轴台词，就能知道发生了什么」—— 台词不是可选装饰，是判断的一等输入。
 * 这里只负责把字幕变成秒索引，不做任何理解。
 */
export function parseSrt(raw) {
  const out = [];
  const blocks = String(raw || '').replace(/\r/g, '').split(/\n{2,}/);
  for (const b of blocks) {
    const lines = b.split('\n').map((x) => x.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const ti = lines.findIndex((l) => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(l));
    if (ti < 0) continue;
    const m = lines[ti].match(/(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/);
    if (!m) continue;
    const at = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
    const text = lines.slice(ti + 1).join(' ').trim();
    if (text) out.push({ at: round(at, 2), text });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/**
 * 写入一个板块。**合并语义**：
 * - style：整体替换（画风判断一次就够）
 * - caste：按 name 合并（同名角色合并字段，新角色追加）
 * - timeline：按 at 合并（同秒覆盖，新秒插入后按 at 排序）
 * - covered：按 at 合并（同一秒的部位取并集，不覆盖之前的）
 *
 * @param {string} input
 * @param {{style?:object, caste?:array, timeline?:array, covered?:array}} patch
 * @returns {Promise<{dir:string, written:string[]}>}
 */
export async function merge(input, patch) {
  const dir = await ledgerDir(input);
  await mkdir(dir, { recursive: true });
  const written = [];
  const warnings = [];

  if (patch.style && typeof patch.style === 'object') {
    const prev = (await readJson(join(dir, FILES.style), {})) || {};
    await writeFile(join(dir, FILES.style), JSON.stringify({ ...prev, ...patch.style, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    written.push(FILES.style);
  }

  if (Array.isArray(patch.caste) && patch.caste.length > 0) {
    const prev = await readJson(join(dir, FILES.caste), []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const row of patch.caste) {
      if (!row || typeof row !== 'object') continue;
      const name = String(row.name || row.id || '').trim();
      if (!name) continue;
      // **宽松匹配**：`凝光` 与 `凝光（原神）` 是同一个角色，精确比对会各建一条。
      // 实测一条片里因此出现三个"人物"条目（还混进一个道具）。
      // **一切按秒走**：角色的每次出场都留一条时间记录，格式照原文
      //   XX秒:建立人物形象
      //         人物素体外貌 xxxx
      //   XX秒:角色不变
      // 这样合并时间轴时每一秒都有内容，不会出现空白格。
      const at = Number.isFinite(Number(row.at)) ? Number(row.at) : null;
      // 原文格式：`XX秒:建立人物形象` + 下一行 `人物素体外貌 xxxx`
      const kind = String(row.kind || (row.appearance ? '建立人物形象' : '')).trim();
      const entry = at === null ? null : { at, kind, text: String(row.appearance || row.text || '').trim() };

      const idx = list.findIndex((e) => nameMatches(name, e.name || e.id));
      if (idx >= 0) {
        const merged = { ...list[idx], ...row, name };
        if (entry) {
          const prevEntries = Array.isArray(list[idx].entries) ? list[idx].entries.slice() : [];
          const ei = prevEntries.findIndex((x) => Math.abs(Number(x.at) - at) < 0.011);
          if (ei >= 0) prevEntries[ei] = entry;
          else prevEntries.push(entry);
          prevEntries.sort((a2, b2) => Number(a2.at) - Number(b2.at));
          merged.entries = prevEntries;
        }
        list[idx] = merged;
      } else {
        list.push({ ...row, name, ...(entry ? { entries: [entry] } : {}) });
      }
    }
    await writeFile(join(dir, FILES.caste), JSON.stringify(list, null, 2), 'utf8');
    written.push(FILES.caste);
  }

  if (Array.isArray(patch.timeline) && patch.timeline.length > 0) {
    const prev = await readJson(join(dir, FILES.timeline), []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const row of patch.timeline) {
      if (!row || typeof row !== 'object') continue;
      const at = Number(row.at);
      if (!Number.isFinite(at)) continue;
      const idx = list.findIndex((e) => Math.abs(Number(e.at) - at) < 0.01);
      if (idx >= 0) list[idx] = { ...list[idx], ...row, at };
      else list.push({ ...row, at });
    }
    list.sort((a, b) => Number(a.at) - Number(b.at));
    await writeFile(join(dir, FILES.timeline), JSON.stringify(list, null, 2), 'utf8');
    written.push(FILES.timeline);
  }

  if (Array.isArray(patch.covered) && patch.covered.length > 0) {
    const prev = await readJson(join(dir, FILES.covered), []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const row of patch.covered) {
      const at = Number(row?.at);
      if (!Number.isFinite(at)) continue;
      const idx = list.findIndex((e) => Math.abs(Number(e.at) - at) < 0.01);
      const parts = Array.isArray(row.parts) ? row.parts.map(String) : [];
      if (idx >= 0) {
        const prevParts = Array.isArray(list[idx].parts) ? list[idx].parts : [];
        list[idx] = {
          ...list[idx],
          at,
          parts: [...new Set([...prevParts, ...parts])],
          boxes: { ...(list[idx].boxes || {}), ...(row.boxes || {}) },
        };
      } else {
        list.push({ at, parts: [...new Set(parts)], boxes: row.boxes || {} });
      }
    }
    list.sort((a, b) => Number(a.at) - Number(b.at));
    await writeFile(join(dir, FILES.covered), JSON.stringify(list, null, 2), 'utf8');
    written.push(FILES.covered);
  }

  // frames —— 每一帧的**画面四分**（构图/人物/背景/特效）。
  // 这是 Stage 2 的第一步，原文是「首先进行一个大致判断有什么：人物、背景、特效进行 3 个部位划分」，
  // 现在多加了构图（主体位置/占比/切边/前景/留白），因为"画面怎么摆"是后面所有解读的地基。
  // 做成独立数据块而不是一句提示，是因为"漏看画面里的第二个人"已经栽过两次 ——
  // 四分不落地，注意力就全锁在主体身上。
  if (Array.isArray(patch.frames) && patch.frames.length > 0) {
    const prev = await readJson(join(dir, FILES.frames), []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const row of patch.frames) {
      if (!row || typeof row !== 'object') continue;
      const at = Number(row.at);
      if (!Number.isFinite(at)) continue;
      const idx = list.findIndex((e) => Math.abs(Number(e.at) - at) < 0.01);
      if (idx >= 0) list[idx] = { ...list[idx], ...row, at };
      else list.push({ ...row, at });
    }
    list.sort((a, b) => Number(a.at) - Number(b.at));
    await writeFile(join(dir, FILES.frames), JSON.stringify(list, null, 2), 'utf8');
    written.push(FILES.frames);
  }

  // transcript —— 带时间轴的台词。**按秒合并**，与 events 对齐。
  // 原文第 1 行就要求「配合带时间轴的字幕」，第 71 行要求「加上时间轴台词」。
  if (Array.isArray(patch.transcript) && patch.transcript.length > 0) {
    const prev = await readJson(join(dir, FILES.transcript), []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const row of patch.transcript) {
      const at = Number(row?.at);
      const text = String(row?.text ?? '').trim();
      if (!Number.isFinite(at) || !text) continue;
      const idx = list.findIndex((e) => Math.abs(Number(e.at) - at) < 0.011);
      if (idx >= 0) list[idx] = { at: round(at, 2), text };
      else list.push({ at: round(at, 2), text });
    }
    list.sort((a, b) => Number(a.at) - Number(b.at));
    await writeFile(join(dir, FILES.transcript), JSON.stringify(list, null, 2), 'utf8');
    written.push(FILES.transcript);
  }

  // events —— **一等公民**，不是 timeline 的附属。
  // 原设计里"XX秒:视角，在干什么，有什么变化"就是这一块；
  // 上一版把它塞进 timeline[].figure 一个字符串，结果「神态」必然吃掉「动作」，
  // 「谁对谁做了什么」永远写不下来。所以这里必须逐字段拆开存。
  //
  // 写完顺手做**咬合校验**：events 里出现的角色名必须能在 caste 里找到。
  // 找不到不是错误（可能是刚出场还没建档），但必须报出来 —— 否则事件里全是
  // 无名氏，caste 写得再细也咬不上剧情。
  if (Array.isArray(patch.events) && patch.events.length > 0) {
    const prev = await readJson(join(dir, FILES.events), []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const row of patch.events) {
      if (!row || typeof row !== 'object') continue;
      const at = Number(row.at);
      if (!Number.isFinite(at)) continue;
      const idx = list.findIndex((e) => Math.abs(Number(e.at) - at) < 0.01);
      if (idx >= 0) list[idx] = { ...list[idx], ...row, at };
      else list.push({ ...row, at });
    }
    list.sort((a, b) => Number(a.at) - Number(b.at));
    await writeFile(join(dir, FILES.events), JSON.stringify(list, null, 2), 'utf8');
    written.push(FILES.events);

    const caste = await readJson(join(dir, FILES.caste), []);
    const known = (Array.isArray(caste) ? caste : [])
      .map((c) => String(c?.name || '').trim())
      .filter(Boolean);
    const unknown = new Set();
    for (const row of list) {
      for (const w of (Array.isArray(row?.who) ? row.who : [])) {
        const nm = String(w?.name || '').trim();
        if (!nm) continue;
        // 画外主体（POV 的持机者 / 只闻其声的人）**不该进 caste** —— caste 回答"长什么样"，
        // 而他没有可见身体。但它必须能出现在 events 的 who 里，否则"谁对谁做了什么"就断了。
        if (/画外|镜头外|off-screen|offscreen/i.test(nm)) continue;
        if (!known.some((k) => nameMatches(nm, k))) unknown.add(nm);
      }
    }
    if (unknown.size > 0) {
      warnings.push(`events 里这些角色在 caste 里没有档案：${[...unknown].join(' / ')} —— 要么补建档（第二阶段），要么名字写错了`);
    }

  }

  return { dir, written, warnings };
}

/**
 * 覆盖率报告：**出结论之前必须看这个**。
 *
 * 分**两级**，这是硬性的：
 *
 * - `seen` = 看过全帧（含 `parts:['scan']` 的均匀采样点）→ 只表示"这秒不用重复抽帧"
 * - `read` = 裁过部位（parts 里有 scan 以外的项）→ **出叙事结论的门槛看这个**
 *
 * 为什么必须分开：早期只有一级，于是"跑一次 scan 就等于宣称全片读完"——
 * 51 个点里 48 个只是 uniform sample、真正裁过部位的只有 3 个，却报「全片已覆盖」。
 * 那道"不看覆盖率就下结论"的防线，被它自己绕过去了。
 *
 * @param {string} input
 * @param {number} [gapSec] 覆盖阈值（秒），省略则按片长/hint 自动取
 * @returns {Promise<{duration:number|null, seen:number[], read:number[], gaps:Array|null, seenGaps:Array|null, gapSec:number, parts:object}>}
 */
export async function coverage(input, gapSec) {
  const l = await load(input);
  const dur = Number(l.style?.duration) || null;
  const rows = Array.isArray(l.covered) ? l.covered : [];
  const atOf = (c) => Number(c?.at);

  const seen = rows.map(atOf).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const read = rows
    .filter((c) => (Array.isArray(c?.parts) ? c.parts : []).some((p) => String(p).toLowerCase() !== 'scan'))
    .map(atOf)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);

  let hintUsed = null;
  // 取整秒：10.005s 的片长算 2.001 的阈值，末段 2.005 的缝就会被判成漏读（浮点边界的假阳性）
  //
  // **阈值随片长收紧**（旧公式 max(2, dur×0.2)：10 秒片给 2 秒，8 个裁点就算"无缺口"，
  // 一条两人对手戏能在几分钟内草率结案 —— 这就是"用时太短"的来源）。
  // 现在 max(1, min(4, dur×0.1))：10s→1s，24s→2.4s，60s 以上封顶 4s。
  let g = Number(gapSec) > 0 ? Number(gapSec) : 0;
  if (!g) {
    const byDur = dur ? Math.max(1, Math.min(4, Math.round(dur * 0.1 * 10) / 10)) : 2;
    let hint = null;
    try {
      hint = JSON.parse(await readFile(join(l.dir, FILES.hint), 'utf8'));
    } catch { /* 没跑过 scan 就没有 hint，按时长公式 */ }
    const hintGap = Number(hint?.gapSec) > 0 ? Number(hint.gapSec) : 0;
    g = hintGap > 0 ? Math.min(byDur, hintGap) : byDur;
    if (hintGap > 0) hintUsed = hint;
  }
  const parts = {};
  for (const c of rows) {
    const at = Number(c.at);
    if (!Number.isFinite(at)) continue;
    for (const p of (Array.isArray(c.parts) ? c.parts : [])) {
      if (!parts[p]) parts[p] = [];
      parts[p].push(round(at, 2));
    }
  }

  const gapsOf = (pts) => {
    const out = [];
    let prev = 0;
    for (const p of pts) {
      if (round(p - prev, 1) > g) out.push({ from: round(prev, 2), to: round(p, 2) });
      prev = p;
    }
    if (dur && round(dur - prev, 1) > g) out.push({ from: round(prev, 2), to: round(dur, 2) });
    return out;
  };

  // **部位覆盖**：只统计真正裁过的部位，按规范 key 合并（"脸部"/"face" 算同一个）。
  // 只读脸的片子看起来和读全的片子一样合格 —— 所以必须有下限。
  const partSet = {};
  for (const [nm, ats] of Object.entries(parts)) {
    if (String(nm).toLowerCase() === 'scan') continue;
    const k = canonKey(nm);
    if (!k) continue;
    partSet[k] = (partSet[k] || 0) + (Array.isArray(ats) ? ats.length : 1);
  }
  const partKeys = Object.keys(partSet);
  // 下限：**固定宽松值 6**（2026-11-11 回滚）。
  // 曾被改成 min(14, max(6, ⌈片长⌉))：10 秒片要 10 个部位、1 秒一个裁点 ——
  // 把一次精读变成十几次裁切，实际跑不动，且 19 个部位本就不可能都入画。
  // 现在只作参考线：低于 6 提示覆盖面薄，不阻断作答。
  const needParts = 6;

  return {
    duration: dur,
    seen,
    read,
    gaps: dur ? gapsOf(read) : null,
    seenGaps: dur ? gapsOf(seen) : null,
    gapSec: g,
    parts,
    partKeys,
    partLabels: partKeys.map((k) => ({ key: k, zh: zhOf(k), hits: partSet[k] })),
    partTotal: PART_TOTAL,
    needParts,
    partShort: Math.max(0, needParts - partKeys.length),
    hint: hintUsed,
  };
}

/** 列这个视频已有的档案（含分板块条数 + 覆盖率）。 */
export async function summarise(input) {
  const l = await load(input);
  const cov = await coverage(input);
  return {
    dir: l.dir,
    exists: existsSync(l.dir),
    style: l.style
      ? {
        estimate: l.style.estimate ?? l.style.genre ?? null,
        duration: l.style.duration ?? null,
        updatedAt: l.style.updatedAt ?? null,
      }
      : null,
    casteCount: l.caste.length,
    casteNames: l.caste.map((c) => c.name).filter(Boolean),
    framesCount: l.frames.length,
    eventsCount: l.events.length,
    timelineCount: l.timeline.length,
    transcriptCount: (l.transcript || []).length,
    timelineCount: l.timeline.length,
    timelineSpan: l.timeline.length
      ? [l.timeline[0].at, l.timeline[l.timeline.length - 1].at]
      : null,
    coverage: cov,
  };
}

/** 清空一个视频的档案（重看不重记）。 */
export async function reset(input) {
  const dir = await ledgerDir(input);
  if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
  return dir;
}

/** 列同一目录下所有视频的档案目录名（便于排查"档案跑哪去了"）。 */
export async function listNear(input) {
  const root = join(dirname(input), '.closeup');
  if (!existsSync(root)) return [];
  try {
    return await readdir(root);
  } catch {
    return [];
  }
}
