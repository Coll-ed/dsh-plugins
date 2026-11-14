// 一次性取证扫描（仓库外，不进任何交付物）：
// 用途 —— 核查"反编译会话是否把 AI 自己能做的活推给用户"这一指控。
// 用法: node scan.mjs <会话目录>
// 做法：逐 zstd 帧解压 → 逐行 JSON → 统计事件类型 → 打印一个 assistant 文本样例（用于确认字段形状）。
import { readdirSync, readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'

function readAll(file) {
  const buffer = readFileSync(file)
  let text = ''
  let offset = 0
  while (offset < buffer.length - 4) {
    if (buffer.readUInt32LE(offset) !== 0xFD2FB528) { offset += 1; continue }
    try { text += zstdDecompressSync(buffer.subarray(offset)).toString('utf8') } catch { /* 帧不完整，跳过 */ }
    offset += 4
  }
  return text
}

const dir = process.argv[2]
const logName = readdirSync(dir).find((n) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n))
if (logName === undefined) { console.error('找不到会话日志'); process.exit(2) }

const events = []
for (const line of readAll(join(dir, logName)).split('\n')) {
  if (line.trim() === '') continue
  try { events.push(JSON.parse(line)) } catch { /* 非 JSON 行 */ }
}

const types = new Map()
for (const e of events) types.set(e.type ?? '?', (types.get(e.type ?? '?') ?? 0) + 1)

console.log(`事件总数 ${events.length}`)
console.log(types.size + ' 种事件类型（按数量降序前 20）：')
for (const [t, c] of [...types].sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log('  ' + t + '  ×' + c)

const first = events.find((e) => JSON.stringify(e).length > 300 && /message/i.test(e.type ?? ''))
if (first !== undefined) {
  console.log('\n样例事件（截断 1400 字）：')
  console.log(JSON.stringify(first).slice(0, 1400))
}
