/**
 * 生成 lib/skills.json —— 插件内置的 skill 介绍表。
 *
 * 为什么不运行时读 ctx.skills：
 *  · 那会依赖 provider 的注册顺序与可见性，插件行为随环境漂移；
 *  · 本表是**策展**结果，可以人工调「when」字段而不用改别人的 SKILL.md。
 *
 * 数据来源（只读，不改任何 SKILL.md）：
 *  · ~/.dsh/skills/<name>/SKILL.md                     用户 skill（skills-management 管）
 *  · _plugins/dsh-guizang-design/{skills,own-skills}   插件自带
 *  · app.asar/.../dsh-agent-preset/skills              预设自带
 *
 * when 字段的取法（按优先级）：
 *  1. 描述里含「当…时使用」「当用户…」「Use when」「用于…」的分句
 *  2. description 前 90 字
 *
 * 用法：node tools/gen-skills.mjs [--check]
 *   --check 只报告差异，不写文件
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const OUT = join(here, '..', 'lib', 'skills.json')
/** 手工策展的 when 覆盖表（优先级最高，重跑不会丢）。 */
const OVERRIDES_PATH = join(here, 'when-overrides.json')

let overrides = {}
try {
  overrides = JSON.parse(readFileSync(OVERRIDES_PATH, 'utf8')).overrides ?? {}
} catch { /* 没有覆盖表也能跑 */ }

const ROOTS = [
  join(homedir(), '.dsh', 'skills'),
  join(homedir(), '.dsh', 'skills-management', 'market', 'skills'),
  'D:/AI/AI实验室/_plugins/dsh-guizang-design/skills',
  'D:/AI/AI实验室/_plugins/dsh-guizang-design/own-skills',
]

/** market 目录只扫一层仓库名，避免把 3,779 个镜像全收进来。 */
function walk(dir, depth, out, root) {
  if (depth > 3) return
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      // market/skills 下是 <owner-repo>/... 的镜像，跳过（那不是生效的 skill）
      if (root.includes('skills-management')) continue
      walk(p, depth + 1, out, root)
      continue
    }
    if (entry.name !== 'SKILL.md') continue
    const skill = readSkill(p, root)
    if (skill) out.push(skill)
  }
}

function readSkill(file, root) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { return null }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return null
  const fm = m[1]
  const name = (fm.match(/^name:\s*(.+)$/m) || [])[1]?.trim().replace(/^["']|["']$/g, '')
  const description = readDescription(fm)
  if (!name || !description) return null
  const disabled = /^disable-model-invocation:\s*(true|yes|on|1)/m.test(fm)
  return {
    name,
    when: pickWhen(description),
    desc: description.slice(0, 160),
    disabled,
    from: relative(root, dirname(file)).split('\\').join('/'),
  }
}

/**
 * 抽取 frontmatter 的 description，兼容三种写法：单行 / 引号包裹 / 块标量（`|` `>`）。
 *
 * 这里刻意不用一条正则吃到底：块标量的结束条件是「下一行顶格」，而 `/m` 下 `$`
 * 会匹配行尾，写成 `(?=…|$)` 会在 `description: |` 那一行就提前命中（实测踩过，
 * 结果 description 只剩一个 `|`）。逐行解析没有这个歧义。
 */
function readDescription(fm) {
  const lines = fm.split(/\r?\n/)
  const start = lines.findIndex((line) => /^description:/.test(line))
  if (start < 0) return ''
  let head = lines[start].replace(/^description:[ \t]*/, '')
  if (/^[|>]/.test(head)) head = ''            // 块标量标记本身不是内容
  const parts = []
  if (head.trim()) parts.push(head.trim())
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') { parts.push(''); continue }
    if (!/^\s/.test(line)) break               // 顶格 → 遇到下一个 key
    parts.push(line.trim())
  }
  return parts.join(' ').trim().replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim()
}

/** 从描述里挑「何时使用」的分句。 */
function pickWhen(description) {
  const cjk = description.match(/当[^。；;]{2,60}?时[^。；;]{0,30}[。；;]?/)
  if (cjk) return cjk[0].replace(/[。；;]$/, '').slice(0, 120)
  const en = description.match(/\bUse\s+(?:when|before|this|it)\b[^.]{2,110}\.?/i)
  if (en) return en[0].replace(/\.$/, '').slice(0, 120)
  const yong = description.match(/用于[^。；;]{2,60}/)
  if (yong) return yong[0].slice(0, 120)
  return description.slice(0, 90)
}

const found = []
for (const root of ROOTS) {
  if (!existsSync(root)) continue
  walk(root, 0, found, root)
}

// 同名去重：先到先得（用户目录优先）
const seen = new Set()
const skills = []
for (const s of found) {
  if (seen.has(s.name)) continue
  seen.add(s.name)
  skills.push(s)
}
skills.sort((a, b) => a.name.localeCompare(b.name))

// 覆盖表优先：手工写的触发条件盖掉自动提取（记录来源，便于下次核对）
let overridden = 0
for (const skill of skills) {
  if (Object.prototype.hasOwnProperty.call(overrides, skill.name)) {
    skill.when = overrides[skill.name]
    skill.whenSource = 'override'
    overridden += 1
  } else {
    skill.whenSource = 'derived'
  }
}
const stale = Object.keys(overrides).filter((name) => !skills.some((s) => s.name === name))

const payload = {
  $comment: '由 tools/gen-skills.mjs 生成，勿手改；改 skill 本身或重跑脚本。disabled=true 表示模型不可调用（只能 /name）。',
  generatedAt: new Date().toISOString().slice(0, 10),
  count: skills.length,
  skills,
}

const text = JSON.stringify(payload, null, 2) + '\n'
if (process.argv.includes('--check')) {
  const prev = existsSync(OUT) ? readFileSync(OUT, 'utf8') : ''
  console.log(prev === text ? '无差异' : '有差异（未写入）')
  console.log('本次扫描:', skills.length, '个 skill')
} else {
  writeFileSync(OUT, text)
  console.log('写入', OUT)
  console.log('共', skills.length, '个 skill；其中 disabled（只能 /name）:', skills.filter((s) => s.disabled).length)
  console.log('when 来源：覆盖表', overridden, '个 / 自动提取', skills.length - overridden, '个')
  if (stale.length > 0) {
    console.log('⚠️ 覆盖表里有已不存在的 skill（可删）：' + stale.join(', '))
  }
  const noWhen = skills.filter((s) => s.whenSource === 'derived' && s.when === s.desc.slice(0, 90))
  console.log('仍靠「描述前 90 字」兜底的:', noWhen.length, noWhen.map((s) => s.name).join(', '))
}
