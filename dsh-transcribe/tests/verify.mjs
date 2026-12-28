/**
 * 离线自检 dsh-transcribe。
 *
 * 真跑 ffmpeg（生成 3 秒正弦波），桩掉 globalThis.fetch（不花钱、不出网），断言：
 *   1. 工具定义形状正确（名字 / 参数 / output schema / render）
 *   2. 3 秒音频 → 1 个切片、fetch 调用 1 次、文本正确拼接
 *   3. multipart 里确实带了 file 字段，且是 16kHz 单声道 WAV
 *   4. 时间戳模式会给每片加 [mm:ss]
 *   5. 超过 maxMinutes 直接拒绝（避免失控扣费）
 *   6. 文件不存在 / 空路径 → 明确报错
 *   7. 上游非 200 → 报错里带状态码与原始 message
 *   8. 临时目录用完即删（工作目录里不再有 chunk-*.wav）
 *
 * 用法：node tests/verify.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const results = []
const check = (label, pass, detail) => results.push({ label, pass, detail })

// ---------- 造一个 3 秒测试音频 ----------
const workRoot = await mkdtemp(join(tmpdir(), 'transcribe-test-'))
const sample = join(workRoot, 'sample.wav')
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
  '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', sample,
])

// ---------- 桩 fetch ----------
/** 真 fetch 留一份：本地兼容端点要用真网络（只桩掉 api.deepseek.com）。 */
const realFetch = globalThis.fetch
let fetchCalls = 0
let lastForm = null
let lastAuth = null
globalThis.fetch = async (url, init) => {
  if (!String(url).includes('api.deepseek.com')) return realFetch(url, init)
  fetchCalls += 1
  lastForm = init.body
  lastAuth = init.headers?.authorization
  return new Response(JSON.stringify({
    request_id: 'test-' + fetchCalls,
    text: '这是第' + fetchCalls + '片',
    duration_ms: 3000,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

// ---------- 桩 ctx ----------
const fakeCtx = {
  get: (name) => (name === 'credentials' ? { resolve: async () => ({ value: 'test-key' }) } : undefined),
  effect: (fn) => fn(),
  tools: { register: () => () => {} },
}

const mod = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)

// 1) 工具定义形状
{
  let registered = null
  mod.apply({ ...fakeCtx, tools: { register: (def) => { registered = def; return () => {} } } })
  await new Promise((r) => setTimeout(r, 30))
  check('工具已注册且名为 transcribe_audio', registered?.name === 'transcribe_audio', registered?.name)
  const props = Object.keys(registered?.parameters?.properties ?? {})
  check('参数为 path + timestamps', props.join(',') === 'path,timestamps', props.join(','))
  check('path 必填', (registered?.parameters?.required ?? []).includes('path'))
  check('声明了 output.schema 与 render',
    Boolean(registered?.output?.schema) && typeof registered?.output?.render === 'function')
}

// 2) 正常转写
{
  const value = await mod.transcribeFile(fakeCtx, { path: sample })
  check('3 秒音频 → 1 个切片', value.chunks === 1, String(value.chunks))
  check('fetch 只调 1 次', fetchCalls === 1, String(fetchCalls))
  check('文本被拼上', value.text === '这是第1片', JSON.stringify(value.text))
  check('返回时长约 3 秒', Math.abs(value.durationSec - 3) < 0.5, String(value.durationSec))
  check('请求带 Bearer key', lastAuth === 'Bearer test-key', String(lastAuth))
  check('body 是 FormData 且含 file 字段',
    lastForm instanceof FormData && (lastForm.get('file') instanceof Blob || lastForm.has('file')))
  if (lastForm instanceof FormData) {
    const file = lastForm.get('file')
    const buf = Buffer.from(await file.arrayBuffer())
    const rate = buf.readUInt32LE(24)
    const channels = buf.readUInt16LE(22)
    check('上传的是 16kHz 单声道 WAV',
      buf.toString('ascii', 0, 4) === 'RIFF' && rate === 16000 && channels === 1,
      `riff=${buf.toString('ascii', 0, 4)} rate=${rate} ch=${channels}`)
  }
  check('上报了预估费用', typeof value.estimatedYuan === 'number' && value.estimatedYuan >= 0, String(value.estimatedYuan))
}

// 3) 时间戳模式
{
  fetchCalls = 0
  const value = await mod.transcribeFile(fakeCtx, { path: sample, timestamps: true })
  check('时间戳模式前缀 [00:00]', value.text.startsWith('[00:00]'), JSON.stringify(value.text.slice(0, 20)))
}

// 4) 超过 maxMinutes 拒绝
{
  let message = ''
  try {
    await mod.transcribeFile(fakeCtx, { path: sample, maxMinutes: 0.01 })
  } catch (error) { message = String(error.message) }
  check('超过 maxMinutes 被拒绝', message.includes('超过上限'), message.slice(0, 60))
}

// 5) 文件不存在 / 空路径
{
  let m1 = ''
  try { await mod.transcribeFile(fakeCtx, { path: join(workRoot, 'nope.wav') }) } catch (e) { m1 = String(e.message) }
  check('文件不存在 → 报错', m1.includes('文件不存在'), m1.slice(0, 40))
  let m2 = ''
  try { await mod.transcribeFile(fakeCtx, { path: '' }) } catch (e) { m2 = String(e.message) }
  check('空路径 → 报错', m2.includes('必须给 path'), m2.slice(0, 40))
}

// 6) 上游非 200
{
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'audio too long' } }), {
    status: 400, headers: { 'content-type': 'application/json' },
  })
  let m = ''
  try { await mod.transcribeFile(fakeCtx, { path: sample }) } catch (e) { m = String(e.message) }
  check('上游 400 → 带状态码与原始 message',
    m.includes('HTTP 400') && m.includes('audio too long'), m.slice(0, 80))
}

// 7) 临时目录已清理（工作目录只剩我们的测试文件）
{
  const left = (await readdir(workRoot)).filter((n) => n.includes('chunk-'))
  check('切片临时文件已清理', left.length === 0, left.join(',') || '(无残留)')
}

// 8) 本地 OpenAI 兼容端点（给 watch-ears / video-storyboard 指向）
{
  // 上一个用例把 fetch 换成了固定 400 的桩，这里必须先恢复“本地放行 + ASR 打桩”的路由桩
  fetchCalls = 0
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('api.deepseek.com')) return realFetch(url, init)
    fetchCalls += 1
    return new Response(JSON.stringify({ text: '这是第' + fetchCalls + '片', duration_ms: 3000 }), { status: 200 })
  }
  const shim = await mod.startShim(fakeCtx, { shimPort: 0 })
  const base = `http://127.0.0.1:${shim.port}`
  try {
    const health = await realFetch(base + '/health')
    check('shim /health 可用', health.status === 200, String(health.status))

    const models = await (await realFetch(base + '/v1/models')).json()
    check('shim /v1/models 有条目（doctor 会查）',
      Array.isArray(models?.data) && models.data.length > 0, JSON.stringify(models).slice(0, 60))

    const { readFileSync } = await import('node:fs')
    const form = new FormData()
    form.append('file', new Blob([readFileSync(sample)], { type: 'audio/wav' }), 'sample.wav')
    const res = await realFetch(base + '/v1/audio/transcriptions', { method: 'POST', body: form })
    const json = await res.json()
    check('shim 转写返回 200 且带 text',
      res.status === 200 && typeof json?.text === 'string' && json.text.length > 0,
      `status=${res.status} text=${JSON.stringify(json?.text)}`)
    check('shim 内部走了 DeepSeek ASR（fetch 被调用 1 次）', fetchCalls === 1, String(fetchCalls))

    const bad = await realFetch(base + '/v1/audio/transcriptions', { method: 'POST', body: 'not-multipart' })
    check('shim 对非 multipart 返回 400', bad.status === 400, String(bad.status))
  } finally {
    await shim.close()
  }
}

console.log('--- 自检结果 ---')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)
await rm(workRoot, { recursive: true, force: true })
// 不用 process.exit()：Windows 上强退会和 server 的 async handle 撞出 libuv 断言
process.exitCode = failed === 0 ? 0 : 1
