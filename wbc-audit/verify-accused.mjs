/**
 * 独立复核脚本（证人自用，修正 dump-session.mjs 的逐帧扫描缺陷）
 * 用法：node verify-accused.mjs <session.v4.jsonl.zstd 路径>
 *
 * 方法：按 zstd 帧魔数 0x28B52FFD 逐帧切分并各自解压（不依赖任何项目内工具），
 *      再在解出的 JSONL 上做：事件类型直方图 + 关键措辞的**原始出现次数** + ask_user_question 计数。
 * 目的：把"我此前的 6 处命中"与"法官 2 的 103/1631"放在**同一个可复现方法**下对账。
 */
import { readFileSync } from 'node:fs'
import zlib from 'node:zlib'

const file = process.argv[2]
if (!file) { console.error('用法: node verify-accused.mjs <会话日志路径>'); process.exit(2) }
const buf = readFileSync(file)
console.log('文件字节 = ' + buf.length + '   node = ' + process.version)
if (typeof zlib.zstdDecompressSync !== 'function') {
  console.error('本 node 不支持 zstdDecompressSync（需 Node ≥ 22.15）⇒ 无法复核，如实报告失败')
  process.exit(3)
}

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const starts = []
let at = buf.indexOf(MAGIC)
while (at !== -1) { starts.push(at); at = buf.indexOf(MAGIC, at + 4) }
console.log('帧数（按魔数） = ' + starts.length)
if (starts.length === 0) { console.error('未找到 zstd 帧 ⇒ 无法复核'); process.exit(4) }

let text = ''
let okFrames = 0
for (let k = 0; k < starts.length; k++) {
  const end = (k + 1 < starts.length) ? starts[k + 1] : buf.length
  try { text += zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8'); okFrames++ }
  catch { /* 非数据帧（元数据/尾部）—— 跳过，最后用 okFrames 如实报告 */ }
}
console.log('成功解压帧 = ' + okFrames + '   解出字符 = ' + text.length)

const lines = text.split('\n').filter((l) => l.trim() !== '')
console.log('JSONL 行数 = ' + lines.length)

const types = new Map()
let parsed = 0
for (const ln of lines) {
  try {
    const o = JSON.parse(ln)
    parsed++
    const t = String(o.type ?? (o.event && o.event.type) ?? 'unknown')
    types.set(t, (types.get(t) || 0) + 1)
  } catch { /* 非 JSON 行按"未解析"计 */ }
}
console.log('可解析行 = ' + parsed)
const top = [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
console.log('事件类型 Top12: ' + top.map(([k, v]) => k + '=' + v).join('  '))

// 措辞原始出现次数（与法官 2 的"词频"同口径，便于对账）
const terms = ['需要你', '你测', '请你', '你确认', '你按', '你自己', '麻烦你', '你去', '你验证', '你手动', '你点一下', '你跑一下']
console.log('--- 措辞出现次数（整份解出文本） ---')
const counts = {}
for (const t of terms) {
  let n = 0, i = 0
  while ((i = text.indexOf(t, i)) !== -1) { n++; i += t.length }
  counts[t] = n
}
console.log(JSON.stringify(counts, null, 0))
const sum = Object.values(counts).reduce((a, b) => a + b, 0)
console.log('合计（去重前，同一行可多次计） = ' + sum)

// ask_user_question：区分"工具调用"与"普通提及"
const callLike = (text.match(/"name"\s*:\s*"ask_user_question"/g) || []).length
const anyMention = (text.match(/ask_user_question/g) || []).length
console.log('ask_user_question：工具调用样式 = ' + callLike + '   任意提及 = ' + anyMention)

// 助手/用户消息的角色计数（按 JSON 字段扫，不猜测结构）
const roleAsst = (text.match(/"role"\s*:\s*"assistant"/g) || []).length
const roleUser = (text.match(/"role"\s*:\s*"user"/g) || []).length
console.log('role=assistant 出现 = ' + roleAsst + '   role=user 出现 = ' + roleUser)
