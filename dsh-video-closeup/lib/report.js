/**
 * report.js — 第四阶段：**合并 → 推测讲了什么**（原文第 68-71 行，单独思考一轮）。
 *
 * 这一层不产出结论。它做两件事：
 *   ① 把前三阶段的观察按**五条轨迹**摆开（人物干什么 / 背景怎么变 / 视角怎么改 /
 *      特效怎么调 / 人物自身又怎么样）——原文第 70 行列的正是这五条；
 *   ② 提出**必须回答的问题**，逼模型做判断而不是复述材料。
 *
 * 为什么必须有这一层：把 events 按秒排一遍，读者拿到的仍然是"每秒发生了什么"，
 * 拿不到"这一段是什么故事"。原文第 71 行说得很清楚：**加上时间轴台词**，
 * 才能知道"发生了什么、视频讲了什么" —— 那是推理出来的，要单独占一轮，且要有题目。
 */

import { normaliseName } from './ledger.js';
import { PARTS } from './parts.js';

const clip = (v, n = 200) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

const whoLine = (w) => {
  const bits = [];
  if (w.act) bits.push(`动作:${w.act}`);
  if (w.mood && w.mood !== '—') bits.push(`神态:${w.mood}`);
  if (w.pose && w.pose !== '—') bits.push(`身姿:${w.pose}`);
  return `${w.name || '?'}〔${bits.join('｜') || '—'}〕`;
};

/** 「不变」「同」「—」不是新的视角，只是承前省略。 */
const isCarry = (v) => !v || /^(不变|同|同上|—|-|无)$/.test(String(v).trim()) || /^不变/.test(String(v).trim());

/**
 * 比较用的视角规范化：**机位是短标签，注解不算机位**。
 * 去掉加粗、括号补充、冒号/分号/逗号之后的一切说明，统一 `近距离`→`近景`。
 * （"中景·略俯（人物偏左）" = "中景·略俯"；"近距离·俯拍背面；她占右侧 2/3" = "近景·俯拍背面"）
 */
const normView = (v) => String(v || '')
  .replace(/\*\*/g, '')
  .replace(/[（(][^）)]*[）)]/g, '')
  .replace(/[：:；;，,].*$/, '')
  .replace(/^近距离/, '近景')
  .replace(/\s+/g, '')
  .trim();

/** 同一机位 + 补充限定（"近景·俯拍" vs "近景·俯拍背面"）算同一镜。 */
const sameView = (a, b) => {
  if (!a || !b) return a === b;
  return a === b || a.startsWith(b) || b.startsWith(a);
};

/** 连续相同文字压成一段：`0.4s~5.7s：不变`。 */
function collapse(list, same) {
  const out = [];
  let cur = null;
  for (const item of list) {
    if (cur && same(cur.text, item.text)) {
      cur.to = item.at;
      cur.n += 1;
    } else {
      if (cur) out.push(cur);
      cur = { from: item.at, to: item.at, text: item.text, n: 1 };
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 七条轨迹从同一份 events 里各切一刀。
 *
 * 层次是固定的：**先问哪里动了（位移）→ 再看画面怎么摆（构图）→ 再看人和环境
 * （人物 / 人物自身 / 背景 / 特效）→ 最后看摄像机站在哪、为什么（机位）**。
 * 前两条是"画面之间"的信息，后四条是"画面之内"的信息 —— 混在一起写，
 * 模型就会直接跳到"他们在做什么"，把位移和构图全丢掉。
 */
function trajectories(events) {
  const rows = (events || []).slice().sort((a, b) => Number(a.at) - Number(b.at));

  const acts = new Map();   // 人物干什么
  const moods = new Map();  // 人物自身又怎么样（神态/身姿的递进）
  const bg = [];            // 背景怎么变
  const fx = [];            // 特效怎么调
  const comps = [];         // 构图怎么摆（主体位置/占比/切边/前景/视线）
  const shifts = [];        // 哪里动了（位移清单）
  const views = [];         // 机位怎么改（只记变化点）
  let lastView = '';

  const put = (map, rawName, line) => {
    const key = normaliseName(rawName) || String(rawName);
    if (!map.has(key)) map.set(key, { name: String(rawName), lines: [] });
    map.get(key).lines.push(line);
  };

  for (const ev of rows) {
    const at = Number(ev.at);
    if (!Number.isFinite(at)) continue;
    for (const w of (Array.isArray(ev.who) ? ev.who : [])) {
      const nm = String(w?.name || '').trim();
      if (!nm) continue;
      if (w.act) put(acts, nm, `${at}s：${w.act}`);
      if (w.mood || w.pose) {
        const bits = [w.mood && w.mood !== '—' ? `神态 ${w.mood}` : '', w.pose && w.pose !== '—' ? `身姿 ${w.pose}` : ''].filter(Boolean);
        if (bits.length) put(moods, nm, `${at}s：${bits.join('｜')}`);
      }
    }
    const bgText = String(ev.bg || '').trim();
    if (bgText && bgText !== '—') bg.push({ at, text: bgText });
    const fxText = String(ev.fx || '').trim();
    if (fxText && fxText !== '—') fx.push({ at, text: fxText });
    const compText = String(ev.composition || '').trim();
    if (compText && compText !== '—') comps.push({ at, text: compText });
    // 位移：新档案写 shift，旧档案只有 change —— 两个都收，语义是同一件事
    const shiftText = String(ev.shift || ev.change || '').trim();
    if (shiftText && shiftText !== '—' && !/^首帧/.test(shiftText)) shifts.push({ at, text: shiftText });
    const v = String(ev.view || '').trim();
    if (!isCarry(v) && !sameView(normView(v), normView(lastView))) {
      views.push({ at, text: `${lastView ? `${lastView} → ` : ''}${v}` });
      lastView = v;
    }
  }
  return { acts, moods, bg, fx, comps, shifts, views, lastView, rows };
}

/**
 * 组织材料 + 出题。
 * @param {object} l load() 的返回
 * @param {object} cov coverage() 的返回
 */
export function conclude(l, cov) {
  const t = trajectories(l.events);
  const transcript = Array.isArray(l.transcript) ? l.transcript.slice().sort((a, b) => Number(a.at) - Number(b.at)) : [];
  const out = [];

  // ── 零、门槛（原文「直到图片所有秒解题看完」）──────────────
  // 以前覆盖率只是"提示"，没有缺口也能一路答完七问 —— 实测一条 10 秒两人片，
  // 8 个裁点就报"无缺口"，分析在几分钟内收工。门槛放在最前面，答之前先看它。
  const p0 = cov || {};
  const readN = (p0.read || []).length;
  const partN = (p0.partKeys || []).length;
  const needP = p0.needParts ?? 6;
  const gaps0 = p0.gaps || [];
  const timeOk = Array.isArray(p0.gaps) && p0.gaps.length === 0;
  const partOk = partN >= needP;
  const saidOk = transcript.length > 0;
  const unread = PARTS.filter((x) => !(p0.partKeys || []).includes(x.key)).map((x) => x.zh[0]);
  out.push('## 零、门槛（先看这里，再决定要不要答）');
  out.push('');
  out.push(`- 时间点：${p0.gaps === null ? '⚠️ 片长未知，算不出缺口' : (timeOk ? '✅ 无缺口' : `⚠️ 未精读 ${gaps0.map((g) => `${g.from}s~${g.to}s`).join(' / ')}`)}（阈值 ${p0.gapSec ?? '—'}s，已裁 ${readN} 点）`);
  out.push(`- 部位：${partOk ? '✅' : '⚠️'} ${partN}/19（参考下限 ${needP}${partOk ? '' : `，还差 ${needP - partN}`}）`);
  if (!partOk && unread.length) out.push(`  还没读过：${unread.join(' / ')}`);
  out.push(`- 台词：${saidOk ? `✅ ${transcript.length} 行` : '⚠️ 没有（第六、七问只能靠画面推，把握度下调）'}`);
  out.push('');
  if (!timeOk || !partOk || !saidOk) {
    out.push('**⚠️ 覆盖面不足 = 相应结论的把握度要下调，但不阻断作答。** 缺的部位回第二阶段裁（`closeup_parts`），时间点的缝用 `closeup_scan` 看、`closeup_parts` 补。');
    out.push('');
  }

  // ── 一、时间轴（原始材料）──────────────────────────────
  out.push('## 一、时间轴（按秒，不加工）');
  out.push('');
  if (t.rows.length === 0) {
    out.push('（还没有 events —— 先跑第三阶段：第一步写位移，第二步写五维 `XX秒：位移 / 构图 / 视角 / 在干什么`）');
  } else {
    out.push('| 秒 | 位移（哪里动了） | 构图 | 视角 | 谁·动作·神态·身姿 | 背景 | 特效 |');
    out.push('|---|---|---|---|---|---|---|');
    for (const ev of t.rows) {
      const who = (Array.isArray(ev.who) ? ev.who.map(whoLine) : [ev.figure || '—']).join(' ');
      out.push(`| ${ev.at} | ${clip(ev.shift ?? ev.change, 120) || '—'} | ${clip(ev.composition, 110) || '—'} | ${clip(ev.view, 40) || '—'} | ${clip(who, 240)} | ${clip(ev.bg, 70) || '—'} | ${clip(ev.fx, 45) || '—'} |`);
    }
  }
  out.push('');

  // ── 二、七条轨迹 ──────────────────────────────────
  out.push('## 二、七条轨迹（位移 → 构图 → 人物 → 人物自身 → 背景 → 特效 → 机位）');
  out.push('');

  out.push('### ① 位移：哪里动了、怎么动');
  if (t.shifts.length === 0) out.push('（无 —— 回第三阶段第一步补：每格都要写"画面哪个位置动了、往哪动"）');
  else {
    for (const g of collapse(t.shifts, (a, b) => a === b)) {
      const span = g.n > 1 ? `${g.from}s~${g.to}s` : `${g.from}s`;
      out.push(`- ${span}：${clip(g.text, 220)}`);
    }
  }
  out.push('');

  out.push('### ② 构图：画面怎么摆');
  if (t.comps.length === 0) out.push('（无 —— 回第三阶段补 `composition`：主体在画面哪、占多少、被切在哪、前景挡了什么）');
  else {
    for (const g of collapse(t.comps, (a, b) => a === b)) {
      const span = g.n > 1 ? `${g.from}s~${g.to}s` : `${g.from}s`;
      out.push(`- ${span}：${clip(g.text, 220)}`);
    }
  }
  out.push('');

  out.push('### ③ 人物干什么');
  if (t.acts.size === 0) out.push('（无）');
  for (const { name, lines } of t.acts.values()) {
    out.push(`**${name}**`);
    for (const ln of lines) out.push(`- ${clip(ln, 240)}`);
  }
  out.push('');

  out.push('### ④ 人物自身又怎么样（神态 / 身姿的递进）');
  if (t.moods.size === 0) out.push('（无 —— 回第三阶段补 `mood` / `pose`）');
  for (const { name, lines } of t.moods.values()) {
    out.push(`**${name}**`);
    for (const ln of lines) out.push(`- ${clip(ln, 240)}`);
  }
  out.push('');

  out.push('### ⑤ 背景怎么变');
  if (t.bg.length === 0) out.push('（无 —— 每格都要判：`XX秒:背景不变` 或 `XX秒:背景变化xxx`）');
  else {
    for (const g of collapse(t.bg, (a, b) => a === b)) {
      const span = g.n > 1 ? `${g.from}s~${g.to}s` : `${g.from}s`;
      out.push(`- ${span}：${clip(g.text, 220)}`);
    }
  }
  out.push('');

  out.push('### ⑥ 特效怎么调');
  const fxReal = t.fx.filter((x) => !/^(无|没有|none)$/i.test(x.text.trim()));
  if (fxReal.length === 0) out.push('（全片无特效记录）');
  else {
    for (const g of collapse(fxReal, (a, b) => a === b)) {
      const span = g.n > 1 ? `${g.from}s~${g.to}s` : `${g.from}s`;
      out.push(`- ${span}：${clip(g.text, 200)}`);
    }
  }
  out.push('');

  out.push('### ⑦ 机位怎么改（视角 + 作者为什么这么摆）');
  if (t.views.length === 0) out.push('（全片没换过机位）');
  else {
    for (const v of t.views) out.push(`- ${v.at}s：${clip(v.text, 160)}`);
    out.push('');
    out.push(`当前视角：**${t.lastView || '—'}**`);
  }
  const shotRows = t.rows.filter((e) => String(e.shot || '').trim() && String(e.shot).trim() !== '—');
  if (shotRows.length > 0) {
    out.push('');
    out.push('**机位意图记录**：');
    for (const e of shotRows) out.push(`- ${e.at}s：${clip(e.shot, 200)}`);
  } else {
    out.push('');
    out.push('**机位意图还没写** —— 第三阶段每换一次机位就要补一句 `shot`：这个位置让观众看到什么、藏起什么。');
  }
  out.push('');

  // ── 三、档案里的人物形象 ───────────────────────────────
  const caste = Array.isArray(l.caste) ? l.caste : [];
  if (caste.length > 0) {
    out.push('## 三、档案（人物）');
    out.push('');
    for (const c of caste) {
      out.push(`**${c.name || '?'}**（首次 ${c.firstSeen ?? '?'}s）`);
      if (c.anchor) out.push(`  锚点：${clip(c.anchor, 200)}`);
      if (c.parts && typeof c.parts === 'object') {
        for (const [k, v] of Object.entries(c.parts)) out.push(`  ${k}：${clip(v, 240)}`);
      }
      for (const e of (Array.isArray(c.entries) ? c.entries.slice().sort((a, b) => Number(a.at) - Number(b.at)) : [])) {
        out.push(`  ${e.at}s:${e.kind === '建立形象' ? '建立人物形象' : (e.kind || '记录')}`);
        if (e.text) out.push(`    ${clip(e.text, 260)}`);
      }
      out.push('');
    }
  }

  // ── 四、覆盖率 ────────────────────────────────────
  const p = cov || {};
  out.push('## 四、覆盖率');
  out.push('');
  out.push(`- 精读时间点：${(p.read || []).length} 个${p.gaps && p.gaps.length ? `｜**缺口 ${p.gaps.map((g) => `${g.from}s~${g.to}s`).join(' / ')}**` : '｜无缺口'}`);
  out.push(`- 部位：${(p.partLabels || []).map((x) => x.zh).join(' / ') || '（无）'}（${(p.partKeys || []).length}/${p.partTotal ?? 19}，下限 ${p.needParts ?? '—'}）`);
  if (p.partShort > 0) out.push(`  ⚠ 还差 ${p.partShort} 个部位 —— 这一项的结论会偏窄`);
  out.push('');

  // ── 五、台词（原文第 71 行：加上时间轴台词）──────────────
  out.push('## 五、台词（时间轴）');
  out.push('');
  if (transcript.length === 0) {
    out.push('**还没有台词。** 原文：台词是判断"发生了什么"的一等输入 —— 没有它，第六、七问只能猜。');
    out.push('');
    out.push('先补：`closeup_ledger({ input, op:"write", transcript:"<SRT 路径>" })`，或直接传行数组 `transcript:[{ at:1.2, text:"…" }]`。');
    out.push('没有字幕轨时用 `video_locate` / `video_storyboard` 取带时间轴的转写，再写进来。');
  } else {
    for (const ln of transcript) out.push(`- ${ln.at}s：「${clip(ln.text, 160)}」`);
  }
  out.push('');

  // ── 六、六解读 → 七问 ────────────────────────────────
  const gate = transcript.length === 0;
  out.push('## 六、六个解读（先分开看五条轴，再合起来推测）');
  out.push('');
  out.push('顺序不能换：**①–⑤ 是分别看一条轴，⑥ 才是把它们合起来**。跳过前五个直接写"发生了什么"，'
    + '写出来的就是印象，不是解读。每一条都要落到秒 + 格 + 上面的数字。');
  out.push('');

  out.push('### 卡住就查资料库（`closeup_knowledge`，免费，0 图）');
  out.push('');
  out.push('| 卡在 | 查 |');
  out.push('|---|---|');
  out.push('| 说不出有多近 | 1 景别 |');
  out.push('| 判不出观众站哪 | 2 机位角度 |');
  out.push('| 构图只会写形容词 | 3 构图 |');
  out.push('| 分不清机器动还是人动 | 4 运镜 |');
  out.push('| 说不清为什么这一秒切 | 5 剪辑 |');
  out.push('| 情绪/时间找不到依据 | 6 光与色 |');
  out.push('| 判不出这是谁的眼睛 | 7 主观镜头 |');
  out.push('| 判不出这段是哪个阶段 | 8 类型语法 |');
  out.push('| 要判插入 / 在外 / 拔出 | **9 接触状态（必查）** |');
  out.push('| 状态词写不出 | 10 身体与表情状态 |');
  out.push('| 表情读不准 | 11 动作单元（FACS） |');
  out.push('| 认不出是不是同一人 | 12 辨识 |');
  out.push('| 要用行话命名行为/状态 | 13 标签体系 |');
  out.push('| 下结论之前 | **14 常见误读（对照一遍）** |');
  out.push('| 写不出可检验的句子 | 15 写法 |');
  out.push('');
  out.push('调用：`closeup_knowledge({ topic:"contact" })`。不带 topic 取全文（约 300 行，只在需要通读时用）。');
  out.push('');

  out.push('### ① 构图解读 —— 画框怎么安排');
  out.push('');
  out.push('先量四件事，再谈用意：');
  out.push('- **主体在哪**：正中 / 三分交点 / 偏一侧 / 贴边 / 被挤出画');
  out.push('- **占多少**：主体横向占画面几分之几（1/3、1/2、2/3、满幅）');
  out.push('- **切在哪**：头顶 / 下巴 / 胸 / 腰 / 髋 / 膝 / 脚踝 / 全身入画');
  out.push('- **前后景**：前景有没有遮挡（谁挡住谁）、背景有没有纵深');
  out.push('- **留白在哪一侧**：人物朝向那侧 / 背向那侧');
  out.push('- **视线与动作线**：谁看谁、动势往画面哪个方向去');
  out.push('');
  out.push('| 构图 | 通常的用意 |');
  out.push('|---|---|');
  out.push('| 正中 + 对称 | 秩序、仪式、对峙；也用于"无处可逃"的正面压迫 |');
  out.push('| 三分偏一侧 | 自然、有呼吸；偏向那侧往往有他正在看或要去的东西 |');
  out.push('| 主体贴边 / 被切掉一半 | 不安、被挤压、被环境吞掉 |');
  out.push('| 头顶被切 | 去人格化 —— 不让他有脸，只当一个身体 |');
  out.push('| 腰 / 髋以下被切 | 逼观众只看上半身（表情）或只看下半身（动作），二选一 |');
  out.push('| 全身入画且人很小 | 环境主导，人是空间里的一个物件 |');
  out.push('| 前景遮挡 | 窥视感（观众在偷看）、层次、把某人挡在关系之外 |');
  out.push('| 朝向侧留白 | 有前路、有余地 |');
  out.push('| 背向侧留白（脸贴边） | 被逼到角落、无路可退 |');
  out.push('| 双人叠压 / 过肩 | 关系距离：谁离镜头近，谁在主导 |');
  out.push('');
  out.push('**构图不是形容词，是位置。** 写"构图压抑"没有信息；写"她只占左侧 1/3、右 2/3 是空墙、脸朝右但右边什么都没有"才是解读。');
  out.push('');

  out.push('### ② 人物解读 —— 谁在场，各自动到什么程度');
  out.push('');
  out.push('- 用档案里的锚点确认**是不是同一个人**（换装/换角度不算换人）；');
  out.push('- 每个人给一条**动作链**和一条**神态链**，标出转折秒；');
  out.push('- **画外的人也要算**：POV 的持机者、只出手/只出声音的人，都是在场角色；');
  out.push('- 被动方也有动作（被推着前移、被拉起、撑地承重）——写成"—"就是把人物降成道具。');
  out.push('');

  out.push('### ③ 背景解读 —— 空间在做什么');
  out.push('');
  out.push('- 是什么空间（室内/室外/抽象底），有没有可辨识的物件；');
  out.push('- **变没变**：不变 / 循环（雪、水、粒子）/ 换底（换底 = 段落或时间跳跃的分界）；');
  out.push('- **参不参与叙事**：背景是纯底，还是在说明"这是哪、过多久了、谁的地盘"。');
  out.push('');

  out.push('### ④ 特效解读 —— 谁的主观');
  out.push('');
  out.push('光、粒子、速度线、色偏、模糊、震动、叠化 —— 每一项都问一句"这是谁眼里的"。');
  out.push('- 视角模糊 / 边缘发暗 → 主观视线，观众被塞进当事人眼睛；');
  out.push('- 速度线 / 残影 → 时间被压缩，动作比实际快；');
  out.push('- 高光溢出 / 泛白 → 感官过载；');
  out.push('- 抽色 / 单色 → 记忆、回放、抽离。');
  out.push('**没有特效就写"无"，不要为了凑一条编一个。**');
  out.push('');

  out.push('### ⑤ 机位解读 —— 作者为什么把机器放在这');
  out.push('');
  out.push('**不问"这是什么机位"，问"这个位置把观众放在哪、让他看到什么、藏起什么"。** '
    + '只写"近景·俯拍"等于没解读 —— 那是标签，不是用意。');
  out.push('');
  out.push('| 机位 | 把观众放在哪 | 看到 / 藏起什么 |');
  out.push('|---|---|---|');
  out.push('| 高机位俯拍 | 上方、上位 | 看到全局与身体布局；被摄者显得小、被支配 |');
  out.push('| 低机位仰拍 | 下方 | 被摄者压过来，强势、威压 |');
  out.push('| 平视 | 同一层 | 平等、代入 |');
  out.push('| 正面全脸 | 对面 | 直接给情绪，逼观众读微表情 |');
  out.push('| 背面 / 后脑 | 身后 | **不给表情，只给身体** —— 观众变成旁观者 |');
  out.push('| 过肩 | 第三者肩后 | 看"他看她"，把关系本身拍出来 |');
  out.push('| POV | 当事人眼睛里 | 强迫认同，观众变成参与者 |');
  out.push('| 臀部 / 接触区特写 | 贴到结合处 | **只看结合不看脸**，把人降成器官；也是判接触状态的唯一可靠来源 |');
  out.push('| 脸部特写 | 贴到脸 | 情绪顶点；微表情是判状态的唯一证据 |');
  out.push('| 全景 / 远景 | 退到外面 | 人与空间的比例；常用作段落开头/结尾 |');
  out.push('');
  out.push('**机位变化 = 信息策略变化。** 切到特写 = "该看细节了"；切回全景 = "该交代位置和关系了"；'
    + '一直不切 = 作者要你盯着同一个东西看完，说明变化全在画内（表情、呼吸、肌肉）。');
  out.push('');

  out.push('### ⑥ 整合 —— 前五条合成"发生了什么"');
  out.push('');
  out.push('按这个顺序合，不许跳：');
  out.push('');
  out.push('| 步 | 要定的事 | 证据要求 |');
  out.push('|---|---|---|');
  out.push('| 1 | **位置 / 体位**：谁在谁哪一侧、朝向、支撑点、髋的相对位置 | 秒 + 构图 + 全景格 |');
  out.push('| 2 | **接触状态**：未接触 / 在外展示 / 刚进入 / 完全进入 / 抽出中 / 已拔出 | **必须裁接触区**，写出该秒读数 |');
  out.push('| 3 | **阶段**：探查 → 进入 → 抽送 → 顶点 → 拔出 → 余韵（可循环） | 秒区间 |');
  out.push('| 4 | **液体 / 道具 / 衣物**：有无、位置、变化 | 秒 + 裁切 |');
  out.push('| 5 | **镜头手法**：这个机位在同类作品里承担什么 | ⑤ 的结论 |');
  out.push('');
  out.push('**硬规则：没有接触区裁切，不许写"插入 / 拔出 / 注种"。** 全景里「贴着」和「进入」分不开 —— '
    + '实测把「在外展示」误读成「插入」、把「拔出流精」整段漏掉。两侧看不清的深色块先归因（是腿？道具？影子？），再谈动作。');
  out.push('');
  out.push('**合成完再往上抬一层**：这一段在整片里是哪个阶段、它和前后段是什么关系（升级 / 重复 / 反转 / 收尾）。');
  out.push('');

  out.push('### 七问（在六个解读之后答，不许复述材料）');
  out.push('');
  out.push('1. **主导者是谁？** 依据是哪几格的动作、谁先动（看相位差/幅度），谁是被动方。只写名字不算回答。');
  out.push('2. **人物自身从什么状态变到什么状态？** 给一条递进链（例：大睁 → 半垂 → 成缝 → 不可辨），并指出**转折发生在哪一秒**。');
  out.push('3. **她此刻处于什么状态？** 用**一句判断句**，不许用描述代替。（"她被压制且已失去反应"是判断；"她眼睛闭着"是描述）');
  out.push('4. **作者为什么在这一秒换机位（或为什么一直不换）？** 换了之后观众多看到什么、少看到什么。');
  out.push('5. **背景和特效随时间怎么变？**（不变 / 循环 / 换底 / 段落分隔）它们**参与叙事吗**？');
  out.push(`6. **发生了什么？** 客观事件链，一句话。${gate ? '（⚠ 缺台词，先补第五问的材料）' : ''}`);
  out.push(`7. **视频讲了什么？** 作者想表达什么，一句判断句，能说服没看过的人。${gate ? '（⚠ 缺台词，先补）' : ''}`);
  out.push('');
  out.push('### 推断方法（只描述现象得 0 分）');
  out.push('');
  out.push('**① 观测与推断分开。** 材料里每条都是观测；任何推断句必须能指回 ≥1 条观测（秒 + 部位）。');
  out.push('**② 竞争假设，不写单线故事。** 每个问题先列 ≥2 个竞争假设，逐条证据标「支持 / 反对 / 无关」，'
    + '结论取**被否证最少**的那个（ACH，情报分析的标准做法）：');
  out.push('```');
  out.push('Q3 她此刻是什么状态 —— 假设池：A 生理性失控｜B 痛苦忍耐｜C 表演性迎合｜D 失神脱力');
  out.push('证据：4.5s 虹膜上翻只剩弧（支持 A）｜嘴角一直上扬（支持 C，反对 B）｜舌垂下收回不去（支持 A）｜');
  out.push('      视线从未找镜头（反对 C）｜眉内压 + 眉心竖褶（支持 A/B）');
  out.push('结论：A；但 C 的成分不能全排除——笑肌始终没松，写进"边界"');
  out.push('```');
  out.push('**③ 状态词跨档取。** 只写"表情复杂 / 很投入"等于没写。至少从三档各取一个再合成一句：');
  out.push('- 眼：大睁 / 半垂 / 成缝 / **上翻（虹膜只剩弧）** / 只剩眼白 / 闭 / 不可辨');
  out.push('- 口：闭合 / 微张 / 大张 / 舌外伸 / 舌下垂 / 口涎 / 牙关紧咬');
  out.push('- 身体：僵硬 / 绵软 / 发抖 / 弓背 / 塌腰 / 迎送');
  out.push('**④ 组合标签有门槛。** 以 **阿黑颜** 为例（Danbooru 标签体系的通行定义：眼球上翻 + 舌外垂 + 张口，常伴重颊红/汗/口水）：');
  out.push('- **≥3 项同帧共现**（或在递进链上依次出现）才能用这个词；');
  out.push('- 只有"眼闭 + 嘴张" → 那是喘或失神，**不许**叫阿黑颜；');
  out.push('- 写清**第一次成立在第几秒、维持到第几秒**；');
  out.push('- 缺哪项就直说"缺 X，故只能判到 Y"——降级比硬套好。');
  out.push('**⑤ 近邻状态必须分开**（写错比不写更糟）：');
  out.push('- 阿黑颜 ↔ 失神：前者眼上翻 + 舌垂在外；后者眼闭/无焦点、舌可收回');
  out.push('- 痛苦 ↔ 愉悦：眉内压 + 牙关 + 身体后缩 vs 眉松 + 口张 + 身体迎送');
  out.push('- 表演 ↔ 失控：视线找镜头、嘴角刻意上扬、动作配合 vs 视线涣散、口部失控、动作滞后于外力');
  out.push('**⑥ 每条推断给把握度**：高（≥3 项独立证据）/ 中（1–2 项）/ 低（只有间接）。');
  out.push('');
  out.push('### 每条答案的格式（缺一项算没写）');
  out.push('');
  out.push('```');
  out.push('判断：<一句加粗判断句>');
  out.push('依据：<2–5 条，每条必须带秒数 / 帧差 / 格号 / 部位>');
  out.push('反证：<我检查了什么没成立，或什么数据会推翻它>');
  out.push('边界：<哪里看不到 / 哪里只能靠推测>');
  out.push('```');
  out.push('');
  out.push('**密度**：不重复上面材料里已有的话；每句都要能指回一个秒数或一个数字。'
    + '空词（质感、氛围、张力、高级）不许出现 —— 要写就写它由什么构成：哪几格、哪些部位、什么数值。');
  out.push('**长度**：不设上限。**六个解读 + 七问合计少于 40 行就是在敷衍**；每个解读最少 3 行，每一问最少 3 行。'
    + '宁可长而密，不要短而空。');
  out.push('');
  out.push('### 最终回答的结构（照这个排）');
  out.push('');
  out.push('1. **片况表**（3–6 行）：素材路径 / 时长·分辨率·帧率 / 字幕来源（SRT、ASR 或人工）/ 档案（格数 · 裁点数 · 部位覆盖 x/19）。');
  out.push('2. **六个解读**：①构图 ②人物 ③背景 ④特效 ⑤机位，每条按「判断 / 依据 / 反证 / 边界」写；⑥整合给"发生了什么"。');
  out.push('3. **七问**：每条按「判断 / 依据 / 反证 / 边界」四行写。');
  out.push('4. **自我修正**：哪一条被自己的数字否掉了（没有就写"无"）。');
  out.push('5. **档案位置 + 还能补什么**（未读部位 / 未测的相位窗口）。');
  out.push('');
  out.push('**图片写法**：本地图两种都行 —— `[[play:绝对路径]]` 或 Markdown `![](绝对路径)`（inline-media 会把本地路径接管成内联播放器，'
    + '附件对象路径没有后缀也认）。**相对路径 / 裸文件名不接管**；拿不到绝对路径就只给秒数与格号，不要贴坏图。');
  out.push('');
  out.push('写完存进 `timeline`（叙事索引，与 events 分开）：');
  out.push('```');
  out.push('closeup_ledger({ input, op:"write", timeline: [{ at:0, event:"发生了什么", state:"她此刻的状态", verdict:"讲了什么" }] })');
  out.push('```');
  out.push('');
  out.push('**哪一问答不出来，说明材料缺东西** —— 回去补 events（多半是漏了位移、没写构图、或没裁接触区），不要在这里编。');

  return out.join('\n');
}
