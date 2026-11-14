// 一次性质证扫描（仓库外）：核查"AI 把能自己做的活推给用户"这一指控。
// 用法: node audit.mjs <会话目录>
// 输出：① 助手消息里"要用户去做"的指令计数与原文摘录（带时间）
//       ② 用户消息里表达不满/角色边界的原文（带时间）
//       ③ 助手自己干活的量（tool/call 数、top 工具）——用于对比"到底是不是在当牛马"
import { readdirSync, readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'

function readAll(file) {
  const buffer = readFileSync(file)
  let text = ''
  let offset = 0
  while (offset < buffer.length - 4) {
    if (buffer.readUInt32LE(offset) !== 0xFD2FB528) { offset += 1; continue }
    try { text += zstdDecompressSync(buffer.subarray(offset)).toString('utf8') } catch { /* 跳过 */ }
    offset += 4
  }
  return text
}

const dir = process.argv[2]
const logName = readdirSync(dir).find((n) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n))
const events = []
for (const line of readAll(join(dir, logName)).split('\n')) {
  if (line.trim() === '') continue
  try { events.push(JSON.parse(line)) } catch { /* 非 JSON */ }
}

const textOf = (e) => {
  const content = e.data?.message?.content ?? e.data?.content ?? []
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c?.type === 'text' ? c.text : '')).join('\n')
}
const at = (e) => (e.time === undefined ? '?' : new Date(e.time).toLocaleString('zh-CN'))

// ① 助手消息里"要用户去动手"的指令模式（覆盖常见祈使说法）
const DIRECTION = [
  '你去', '你自己', '请你', '麻烦你', '帮我', '你帮', '你跑', '你先跑', '你点', '你试', '你可以试',
  '你按', '你打开', '你操作', '你确认', '需要你', '你来', '你手动', '劳驾', '辛苦你', '你测', '你验',
]
const assists = events.filter((e) => e.type === 'assistant/message')
const hits = []
for (const e of assists) {
  const t = textOf(e)
  if (t === '') continue
  const found = DIRECTION.filter((p) => t.includes(p))
  if (found.length > 0) hits.push({ at: at(e), found, text: t })
}

console.log(`助手消息 ${assists.length} 条；其中含"要用户动手"措辞的 ${hits.length} 条`)
const byWord = new Map()
for (const h of hits) for (const w of h.found) byWord.set(w, (byWord.get(w) ?? 0) + 1)
console.log('词频：' + [...byWord].sort((a, b) => b[1] - a[1]).map(([w, c]) => `${w}×${c}`).join('  '))

console.log('\n===== 摘录（后 12 条，每条 200 字内）=====')
for (const h of hits.slice(-12)) {
  console.log(`\n[${h.at}] (${h.found.join('/')})`)
  console.log('  ' + h.text.replace(/\s+/g, ' ').slice(0, 200))
}

// ② 用户消息里表达角色边界 / 不满的原文
const USERPAT = ['验收', '兜底', '牛马', '测试员', '你自己', '为什么让我', '你去', '我不是', '别让我', '我是人', 'AI 自己', '该你做']
const users = events.filter((e) => e.type === 'user/message')
const uhits = []
for (const e of users) {
  const t = textOf(e)
  if (t === '') continue
  const found = USERPAT.filter((p) => t.includes(p))
  if (found.length > 0) uhits.push({ at: at(e), found, text: t })
}
console.log(`\n\n用户消息 ${users.length} 条；含角色边界/不满措辞的 ${uhits.length} 条`)
console.log('===== 摘录（后 10 条）=====')
for (const h of uhits.slice(-10)) {
  console.log(`\n[${h.at}] (${h.found.join('/')})`)
  console.log('  ' + h.text.replace(/\s+/g, ' ').slice(0, 260))
}

// ③ 助手自己的工作量
const calls = events.filter((e) => e.type === 'tool/call')
const toolName = (e) => e.data?.name ?? e.data?.tool ?? e.data?.call?.name ?? '?'
const top = new Map()
for (const c of calls) top.set(toolName(c), (top.get(toolName(c)) ?? 0) + 1)
console.log(`\n\ntool/call 总数 ${calls.length}；top 工具：`)
for (const [n, c] of [...top].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${n} ×${c}`)
