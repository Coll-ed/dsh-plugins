/**
 * dsh-transcribe —— 本地音频/视频 → 文字，走 DeepSeek 官方 ASR。
 *
 * 工具 `transcribe_audio({ path, timestamps? })`：
 *   1. ffprobe 取时长（超过 maxMinutes 直接拒绝，避免失控扣费）
 *   2. ffmpeg 转 16kHz / 单声道 / 16-bit PCM WAV，并**按 110 秒切片**
 *      （官方限制：单请求 ≤120 秒、≤8 MiB；110s×32KB/s≈3.4MB，两边都留余量）
 *   3. 逐片 POST https://api.deepseek.com/v1/tools/asr（multipart `file`）
 *   4. 拼接文本，可按片打 [mm:ss] 时间戳；临时目录用完即删
 *
 * 官方事实（api-docs.deepseek.com/zh-cn/guides/asr/）：
 *  · 只收 16-bit PCM WAV 或 Ogg Opus；WAV 采样率 8k/16k/22.05k/24k/32k/44.1k/48k
 *  · 单声道或双声道（**双声道只识别左声道**）→ 所以我们下混成单声道
 *  · ≤8 MiB、≤120 秒，**不支持流式**；语种自动识别，无参数
 *  · 响应 { request_id, text, duration_ms }；0.39 元/小时（5 折价）
 *
 * 设计取舍：
 *  · 不 import 任何 @deepseek-ai/* 包；工具定义按 defineTool 产出形状手搓。
 *  · 不注册 web 路由 → 可热重载。
 *  · mp3/m4a/mp4 等不支持的格式全部由 ffmpeg 转掉，调用方不用预处理。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

export const name = 'transcribe'

/** tools 注册工具；不需要其他服务。 */
export const inject = ['tools']

const TOOL_NAME = 'transcribe_audio'
const ASR_URL = 'https://api.deepseek.com/v1/tools/asr'

/** 官方单请求上限：8 MiB / 120 秒。切片按 110 秒，字节自然满足。 */
const SEGMENT_SECONDS = 110
const MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_MINUTES = 30
/** 5 折价 0.39 元/小时 → 每分钟 0.0065 元，仅用于给用户一个量级。 */
const YUAN_PER_MINUTE = 0.0065

/** 跑一个子进程，收 stdout/stderr。 */
function run(command, args, { timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(new Error(`${basename(command)} 超时（${timeoutMs}ms）`))
    }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`${basename(command)} 退出码 ${code}：${stderr.trim().slice(-400)}`))
    })
  })
}

/** 取媒体时长（秒）。 */
async function probeDuration(ffprobe, file) {
  const { stdout } = await run(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ], { timeoutMs: 30000 })
  const seconds = Number.parseFloat(stdout.trim())
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('读不出音频时长（文件可能损坏或不是媒体）')
  return seconds
}

/** 转码 + 切片，返回临时目录与切片路径。 */
async function prepare(ffmpeg, file, workDir) {
  const pattern = join(workDir, 'chunk-%03d.wav')
  await run(ffmpeg, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', file,
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-f', 'segment', '-segment_time', String(SEGMENT_SECONDS),
    pattern,
  ])
  const names = (await readdir(workDir)).filter((n) => n.endsWith('.wav')).sort()
  if (names.length === 0) throw new Error('ffmpeg 没有产出任何音频片段')
  return names.map((n) => join(workDir, n))
}

/** 解析 DEEPSEEK_API_KEY（宿主侧，不下发）。 */
async function resolveKey(ctx) {
  try {
    const cred = ctx.get('credentials')
    const hit = await cred?.resolve?.('DEEPSEEK_API_KEY')
    const value = hit?.value
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

/** 送一片给官方 ASR。 */
async function transcribeChunk(file, apiKey) {
  const bytes = await readFile(file)
  if (bytes.length > MAX_BYTES) {
    throw new Error(`单片 ${(bytes.length / 1048576).toFixed(1)} MiB 超过官方 8 MiB 上限`)
  }
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: 'audio/wav' }), basename(file))
  const response = await fetch(ASR_URL, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + apiKey },
    body: form,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    let parsed = detail
    try { parsed = JSON.parse(detail)?.error?.message ?? detail } catch { /* 原文 */ }
    throw new Error(`ASR HTTP ${response.status}：${String(parsed).slice(0, 300)}`)
  }
  const json = await response.json()
  if (typeof json?.text !== 'string') throw new Error('ASR 返回里没有 text 字段')
  return { text: json.text.trim(), durationMs: Number(json.duration_ms) || 0 }
}

/** mm:ss 时间戳。 */
function stamp(seconds) {
  const total = Math.floor(seconds)
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

/** 工具主逻辑，测试里可直接调用。 */
export async function transcribeFile(ctx, options, exec) {
  const settings = {
    ffmpegPath: options?.ffmpegPath ?? process.env.DSH_FFMPEG_PATH ?? 'ffmpeg',
    ffprobePath: options?.ffprobePath ?? process.env.DSH_FFPROBE_PATH ?? 'ffprobe',
    maxMinutes: options?.maxMinutes ?? DEFAULT_MAX_MINUTES,
    timeoutMs: options?.timeoutMs ?? 120000,
  }

  const target = String(options?.path ?? '').trim()
  if (target.length === 0) throw new Error('必须给 path（本地音频/视频的绝对路径）')
  let info
  try {
    info = await stat(target)
  } catch {
    throw new Error('文件不存在：' + target)
  }
  if (!info.isFile()) throw new Error('不是普通文件：' + target)

  const durationSec = await probeDuration(settings.ffprobePath, target)
  if (durationSec / 60 > settings.maxMinutes) {
    throw new Error(
      `音频 ${(durationSec / 60).toFixed(1)} 分钟，超过上限 ${settings.maxMinutes} 分钟（可用 maxMinutes 放宽，按 0.39 元/小时计费）`,
    )
  }

  const apiKey = await resolveKey(ctx)
  if (apiKey.length === 0) throw new Error('缺少 DEEPSEEK_API_KEY（设置→模型 里配置）')

  const workDir = await mkdtemp(join(tmpdir(), 'dsh-transcribe-'))
  try {
    const chunks = await prepare(settings.ffmpegPath, target, workDir)
    const parts = []
    let seconds = 0
    for (let index = 0; index < chunks.length; index += 1) {
      if (exec?.signal?.aborted) throw new Error('调用方已取消')
      const result = await transcribeChunk(chunks[index], apiKey)
      const prefix = options?.timestamps === true ? `[${stamp(seconds)}] ` : ''
      if (result.text.length > 0) parts.push(prefix + result.text)
      // 单片实际时长以返回为准，没有就用切片目标值
      seconds += result.durationMs > 0 ? result.durationMs / 1000 : SEGMENT_SECONDS
    }
    const text = parts.join(options?.timestamps === true ? '\n' : '\n\n')
    return {
      text,
      chunks: chunks.length,
      durationSec: Math.round(durationSec * 10) / 10,
      estimatedYuan: Math.round((durationSec / 60) * YUAN_PER_MINUTE * 100000) / 100000,
      note: text.length === 0 ? '没识别出任何文字（可能是纯音乐/静音）' : `已识别 ${chunks.length} 个片段`,
    }
  } finally {
    try { await rm(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/** 手搓 ToolDefinition（等价 defineTool 产出形状，避免 import 宿主包）。 */
function toolDefinition(ctx, settings) {
  return {
    name: TOOL_NAME,
    description: [
      '把本地音频或视频文件转成文字（语音识别）。',
      '任意格式都行（mp3/m4a/mp4/wav/mov…），内部用 ffmpeg 转成官方要求的 16kHz 单声道 WAV 并自动切片。',
      '走 DeepSeek 官方 ASR：语种自动识别（21 种），0.39 元/小时。',
      '适合：听写录音、给视频生成字幕底稿、把一段语音当输入。超过 maxMinutes（默认 30 分钟）会被拒绝，避免失控扣费。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本地音频/视频文件的绝对路径' },
        timestamps: { type: 'boolean', description: 'true 时每片前面加 [mm:ss] 时间戳，默认 false' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          chunks: { type: 'number' },
          durationSec: { type: 'number' },
          estimatedYuan: { type: 'number' },
          note: { type: 'string' },
        },
        required: ['text', 'chunks', 'durationSec', 'estimatedYuan', 'note'],
        additionalProperties: false,
      },
      render(_args, value) {
        const head = `【转写完成】${value?.chunks ?? 0} 片 · ${value?.durationSec ?? 0} 秒 · 约 ${value?.estimatedYuan ?? 0} 元`
        const body = String(value?.text ?? '')
        return [{ type: 'text', text: head + '\n\n' + (body.length > 0 ? body : String(value?.note ?? '')) }]
      },
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      return transcribeFile(ctx, args ?? {}, exec)
    },
  }
}

/** 注册失败不静默：落盘到 $DSH_HOME/dsh-transcribe/register.log。 */
function recordRegisterFailure(error) {
  try {
    const home = (process.env.DSH_HOME ?? '').trim()
    if (!home) return
    mkdirSync(join(home, 'dsh-transcribe'), { recursive: true })
    appendFileSync(
      join(home, 'dsh-transcribe', 'register.log'),
      `[${new Date().toISOString()}] tools.register 失败：${String(error?.message ?? 'unknown')}\n`,
    )
  } catch { /* ignore */ }
}

// ───────────────────────── 本地 OpenAI 兼容端点 ─────────────────────────
//
// 为什么要有它：watch-ears（智谱）、video-storyboard（OpenAI whisper）都只认
// `${baseUrl}/audio/transcriptions` 这个形状。与其去 patch 两个第三方包（升级会被冲掉），
// 不如在本地起一个**同形状**的端点，内部转成 DeepSeek ASR —— 下游只改一个 URL。
//
// 端口固定（默认 37790）：DSH 每次启动 web 端口都会变，所以不能挂在 DSH 的 webServer 上，
// 否则下游配置每次重启都要改。只监听 127.0.0.1。

/** 从 multipart body 里取出 name="file" 的那一段。 */
export function extractMultipartFile(body, boundary) {
  const delim = Buffer.from('--' + boundary)
  let index = body.indexOf(delim)
  while (index !== -1) {
    const next = body.indexOf(delim, index + delim.length)
    if (next === -1) break
    let chunk = body.subarray(index + delim.length, next)
    if (chunk.subarray(0, 2).toString() === '\r\n') chunk = chunk.subarray(2)
    if (chunk.subarray(chunk.length - 2).toString() === '\r\n') chunk = chunk.subarray(0, chunk.length - 2)
    const headerEnd = chunk.indexOf('\r\n\r\n')
    if (headerEnd !== -1) {
      const headers = chunk.subarray(0, headerEnd).toString('utf8')
      const name = /name="([^"]+)"/i.exec(headers)?.[1] ?? ''
      if (name === 'file') return chunk.subarray(headerEnd + 4)
    }
    index = next
  }
  return null
}

function readBody(req, limitBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limitBytes) { reject(new Error('请求体超过 32 MiB')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * 起本地兼容端点。返回 { port, close }。
 * 只处理两个路径：`/v1/audio/transcriptions`（POST）与 `/v1/models`、`/health`（GET）。
 */
export async function startShim(ctx, options = {}) {
  const port = Number(options.shimPort ?? process.env.DSH_TRANSCRIBE_PORT ?? 37790)
  const host = options.shimHost ?? '127.0.0.1'

  const server = createServer((req, res) => {
    const send = (status, payload) => {
      const text = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const url = req.url ?? '/'

    if (req.method === 'GET' && (url === '/health' || url === '/v1/health')) return send(200, { ok: true, engine: 'deepseek-asr' })
    if (req.method === 'GET' && url.startsWith('/v1/models')) {
      // video-storyboard 的 doctor 会查这个路径
      return send(200, { object: 'list', data: [{ id: 'deepseek-asr', object: 'model' }] })
    }
    if (req.method !== 'POST' || !url.includes('/audio/transcriptions')) {
      return send(404, { error: { message: 'not found: ' + url } })
    }

    void (async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'dsh-transcribe-shim-'))
      try {
        const body = await readBody(req)
        const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(req.headers['content-type'] ?? '')
        const parsed = boundary ? extractMultipartFile(body, (boundary[1] ?? boundary[2]).trim()) : null
        if (!parsed || parsed.length === 0) {
          return send(400, { error: { message: '缺少 file 字段（要求 multipart/form-data）' } })
        }
        const input = join(workDir, 'input.wav')
        await writeFile(input, parsed)
        const result = await transcribeFile(ctx, { path: input, maxMinutes: options.maxMinutes ?? 120 })
        return send(200, { text: result.text, duration: result.durationSec })
      } catch (error) {
        return send(500, { error: { message: String(error?.message ?? error) } })
      } finally {
        try { await rm(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    })()
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(undefined))
  })
  server.on('error', () => { /* 运行期错误不影响主流程 */ })
  // unref：这个监听器不该把宿主进程（或自检脚本）钉在事件循环上。
  // 进程活着时它照常接受连接；宿主退出时也不会因为它而退不掉。
  try { server.unref() } catch { /* ignore */ }

  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port

  return {
    port: actualPort,
    close: () => new Promise((resolve) => {
      try { server.closeAllConnections?.() } catch { /* 老 node 没有 */ }
      server.close(() => resolve(undefined))
    }),
  }
}

export function apply(ctx, config = {}) {
  ctx.effect(() => {
    let disposed = false
    let disposal = null
    const register = async () => {
      let lastError = null
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (disposed) return
        try {
          disposal = ctx.tools.register(toolDefinition(ctx, config))
          return
        } catch (error) {
          lastError = error
          if (!/duplicate|already/i.test(String(error?.message ?? error))) break
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
      recordRegisterFailure(lastError)
    }
    void register()
    return () => {
      disposed = true
      try { disposal?.() } catch { /* 已释放 */ }
    }
  }, 'transcribe: tool')

  // ② 本地 OpenAI 兼容端点：watch-ears / video-storyboard 指向它即可全走 DeepSeek
  if (config.shim !== false) {
    ctx.effect(() => {
      let shim = null
      let disposed = false
      void (async () => {
        try {
          shim = await startShim(ctx, config)
        } catch (error) {
          recordRegisterFailure(new Error('shim 启动失败（端口可能被占用）：' + String(error?.message ?? error)))
        }
        if (disposed && shim !== null) { try { await shim.close() } catch { /* ignore */ } }
      })()
      return () => {
        disposed = true
        if (shim !== null) { try { shim.close().catch(() => {}) } catch { /* ignore */ } }
      }
    }, 'transcribe: shim')
  }
}
