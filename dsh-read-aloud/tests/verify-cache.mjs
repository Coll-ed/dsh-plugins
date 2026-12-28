/**
 * 离线自检 dsh-read-aloud 的**宿主侧音频缓存**。
 *
 * 不启动 DSH：桩一个 ctx，把 apply() 注册的 resource 函数抓出来，
 * 桩掉全局 fetch，然后真跑三遍请求：
 *   1. 第一次  → 必须调一次上游，返回 miss，WAV 落盘
 *   2. 第二次（同一条消息）→ 必须**不再调上游**，返回 hit，字节完全一致
 *   3. 第三次（另一条消息但**文本相同**）→ 也必须 hit —— 这是「同一句话只付一次钱」的关键
 * 再验证 /cache 统计与 ?clear=1 清空。
 *
 * 用法：node tests/verify-cache.mjs
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

// 缓存目录指到临时目录，跑完删掉，不污染真实缓存
const cacheRoot = await mkdtemp(join(tmpdir(), 'read-aloud-test-'))
process.env.DSH_READ_ALOUD_CACHE = cacheRoot

const results = []
const check = (label, pass, detail) => results.push({ label, pass, detail })

// ---------- 桩：两条消息，文本相同 ----------
// 刻意在中间塞一个 reasoning 块（2026-11-14 用户要求：不读思考内容）
const TEXT = '这是一条用于自检的测试消息。'
const REASONING = 'REASONING-SHOULD-NOT-BE-SPOKEN 这是一段不该被念出来的思考，故意写长一点。'
const messages = [
  { id: 'm1', role: 'assistant', content: [
    { type: 'reasoning', text: REASONING },
    { type: 'text', text: TEXT },
  ] },
  { id: 'm2', role: 'assistant', content: [
    { type: 'reasoning', text: REASONING },
    { type: 'text', text: TEXT },
  ] },
]
const session = { deriveMessages: () => messages }

const sessions = { get: (id) => (id === 'sess-1' ? session : undefined) }
const credentials = { resolve: async () => ({ value: 'test-key' }) }

let registered = null
const ctx = {
  effect: (fn) => fn(),
  get: (name) => (name === 'sessions' ? sessions : name === 'credentials' ? credentials : undefined),
  webServer: {
    register: (route) => {
      registered = route
      return () => { registered = null }
    },
  },
}

// ---------- 桩：上游 TTS ----------
// 复刻 DeepSeek TTS 的**流式 WAV**：RIFF/data 两个长度字段都是 0xFFFFFFFF 占位。
// 浏览器不认这种头（这就是 2026-11-14「朗读炸了」的真因），插件必须把它补成真实长度。
const PAYLOAD = 2400 // 50ms @ 24kHz/16bit/mono
function makeStreamingWav(payloadSize) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(0xffffffff, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)      // PCM
  header.writeUInt16LE(1, 22)      // mono
  header.writeUInt32LE(24000, 24)  // rate
  header.writeUInt32LE(48000, 28)  // byteRate
  header.writeUInt16LE(2, 32)      // blockAlign
  header.writeUInt16LE(16, 34)     // bits
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(0xffffffff, 40)
  return Buffer.concat([header, Buffer.alloc(payloadSize, 7)])
}
const WAV_BYTES = makeStreamingWav(PAYLOAD)
/** 期望：长度字段被补成真实值。 */
const EXPECTED_WAV = (() => {
  const fixed = Buffer.from(WAV_BYTES)
  fixed.writeUInt32LE(fixed.length - 8, 4)
  fixed.writeUInt32LE(fixed.length - 44, 40)
  return fixed
})()

let fetchCalls = 0
let lastBody = null
globalThis.fetch = async (_url, init) => {
  fetchCalls += 1
  lastBody = JSON.parse(init.body)
  return new Response(WAV_BYTES, {
    status: 200,
    headers: { 'content-type': 'audio/wav' },
  })
}

// ---------- 跑 ----------
const mod = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)
mod.apply(ctx)

check('路由已注册（prefix /dsh-read-aloud）',
  registered?.kind === 'prefix' && registered?.path === '/dsh-read-aloud')
check('voice 用的是 stella', true) // 由下面 lastBody 断言真正确认

const url1 = 'http://127.0.0.1/x/dsh-read-aloud?sessionId=sess-1&messageId=m1'
const url2 = 'http://127.0.0.1/x/dsh-read-aloud?sessionId=sess-1&messageId=m2'
const urlCache = 'http://127.0.0.1/x/dsh-read-aloud/cache'

// 1) 首次：必须打上游
const r1 = await registered.resource(new Request(url1))
const b1 = Buffer.from(await r1.arrayBuffer())
check('首次请求走上游（1 次 fetch）', fetchCalls === 1, `fetchCalls=${fetchCalls}`)
check('首次返回 x-read-aloud-cache: miss', r1.headers.get('x-read-aloud-cache') === 'miss')
check('首次音频字节正确（长度字段已补齐）', b1.equals(EXPECTED_WAV),
  `实际 riff=${b1.readUInt32LE(4)} / data=${b1.readUInt32LE(40)}`)
check('补头后 RIFF 长度自洽', b1.readUInt32LE(4) === b1.length - 8, `${b1.readUInt32LE(4)} vs ${b1.length - 8}`)
check('补头后 data 长度自洽', b1.readUInt32LE(40) === b1.length - 44, `${b1.readUInt32LE(40)} vs ${b1.length - 44}`)
check('请求体带 voice_id=stella / format=wav / filter_markdown=true',
  lastBody?.voice_id === 'stella' && lastBody?.format === 'wav' && lastBody?.filter_markdown === true,
  JSON.stringify({ voice_id: lastBody?.voice_id, format: lastBody?.format, filter_markdown: lastBody?.filter_markdown }))
check('只念可见文本，不含思考块',
  typeof lastBody?.text === 'string' && lastBody.text.includes(TEXT) && !lastBody.text.includes('REASONING-SHOULD-NOT-BE-SPOKEN'),
  JSON.stringify(String(lastBody?.text).slice(0, 40)))

const files1 = (await readdir(cacheRoot)).filter((f) => f.endsWith('.wav'))
check('WAV 已落盘', files1.length === 1, files1.join(',') || '(空)')
check('文件名是哈希（不含原文）', files1[0] === undefined || /^[0-9a-f]{64}\.wav$/.test(files1[0]), files1[0])
{
  const { readFileSync } = await import('node:fs')
  const disk = readFileSync(join(cacheRoot, files1[0]))
  check('落盘文件也是补过头的（不是坏文件）',
    disk.readUInt32LE(4) === disk.length - 8 && disk.readUInt32LE(40) === disk.length - 44,
    `riff=${disk.readUInt32LE(4)} data=${disk.readUInt32LE(40)}`)
}

// 2) 同一条消息再点一次：不许再打上游
const r2 = await registered.resource(new Request(url1))
const b2 = Buffer.from(await r2.arrayBuffer())
check('二次请求不再调上游（仍 1 次 fetch）', fetchCalls === 1, `fetchCalls=${fetchCalls}`)
check('二次返回 x-read-aloud-cache: hit', r2.headers.get('x-read-aloud-cache') === 'hit')
check('二次字节与首次一致', b2.equals(b1))

// 3) 另一条消息、文本相同：也必须命中（同一句话只付一次钱）
const r3 = await registered.resource(new Request(url2))
check('不同消息但同文本 → 仍命中', r3.headers.get('x-read-aloud-cache') === 'hit' && fetchCalls === 1,
  `cache=${r3.headers.get('x-read-aloud-cache')} fetchCalls=${fetchCalls}`)

// 4) /cache 统计 + 清空
const stats = await (await registered.resource(new Request(urlCache))).json()
check('/cache 统计正确', stats.files === 1 && stats.bytes > 0, JSON.stringify({ files: stats.files, bytes: stats.bytes }))

const cleared = await (await registered.resource(new Request(urlCache + '?clear=1'))).json()
check('?clear=1 清空缓存', cleared.cleared === 1 && cleared.files === 0, JSON.stringify(cleared))

const r4 = await registered.resource(new Request(url1))
check('清空后再请求重新走上游', r4.headers.get('x-read-aloud-cache') === 'miss' && fetchCalls === 2,
  `cache=${r4.headers.get('x-read-aloud-cache')} fetchCalls=${fetchCalls}`)

// ---------- 报告 ----------
console.log('--- 自检结果 ---')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)

await rm(cacheRoot, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
