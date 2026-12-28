/**
 * dsh-read-aloud —— host 半。
 *
 * 路由（前缀 `/dsh-read-aloud`）：
 *   `?sessionId=&messageId=`  合成（或从磁盘缓存取）这条消息的 WAV，回给浏览器
 *   `/state`                  兼容路由：client 早期版本查播放状态
 *   `/stop`                   兼容路由：client 现在用 audio.pause()
 *   `/cache`                  缓存统计；`?clear=1` 清空
 *
 * 流程：
 *   1. 按 messageId 从 session 取纯文本（取不到就退回最后一条 assistant）
 *   2. 用「文本 + 音色 + 格式」算 sha256 当缓存键
 *   3. 命中磁盘缓存 → 直接回文件，**不调 API、不扣费**
 *   4. 未命中 → 调 DeepSeek TTS，落盘后再回
 *
 * 设计取舍：
 *  - 缓存放在**插件仓库里**（`<plugin>/.cache/tts/`），生命周期 = 本次 DSH 存活时间：
 *    启动清一次、退出清一次。按**文本哈希**做键，同一句话无论来自哪条消息都只付一次钱。
 *    不放 $DSH_HOME：跟插件放一起，卸载插件即一起消失。
 *  - 音频走「host 合成 → 浏览器播放」而不是交给 mouth：停止是客户端行为，立刻生效。
 *  - API key 只用 ctx.credentials 在 host 侧解析，绝不下发到浏览器。
 *  - 文本落盘只存 WAV，不存原文（文件名是哈希），避免把会话内容复制到缓存目录。
 */
import { createHash, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-read-aloud'

/** sessions 用来取文本；webServer 用来注册路由。credentials 走 ctx.get 懒取。 */
export const inject = ['sessions', 'webServer']

/** 退出清理钩子只装一次（插件重载会重复 apply）。 */
let exitHookInstalled = false

const ROUTE = '/dsh-read-aloud'
const DS_TTS = 'https://api.deepseek.com/v1/tools/tts'
const DS_VOICE = 'stella'
const DS_FORMAT = 'wav'

/** 缓存上限：超过就按 mtime 从旧到新淘汰。 */
const CACHE_MAX_BYTES = 200 * 1024 * 1024
const CACHE_MAX_FILES = 300

/** 插件根目录（lib/index.js 的上一级）。 */
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * 缓存目录：**放在插件仓库里**（`<plugin>/.cache/tts`），生命周期 = 本次 DSH 存活时间。
 *
 * 用户要求（2026-11-14）：
 *  · 不进 $DSH_HOME，跟插件放一起，卸载插件即一起消失；
 *  · DSH 关掉就删 —— 启动时先清一次（兜住上次异常退出留下的），
 *    进程退出时再删一次（`process.once('exit')` + SIGINT/SIGTERM）。
 *  · DSH_READ_ALOUD_CACHE 仍可覆盖（自检脚本用它指到临时目录）。
 */
function cacheDirPath() {
  const override = process.env.DSH_READ_ALOUD_CACHE
  if (typeof override === 'string' && override.trim().length > 0) return override.trim()
  return join(PLUGIN_ROOT, '.cache', 'tts')
}

/** 缓存键：同一句话无论来自哪条消息、哪次点击，都命中同一份。 */
function cacheKey(text) {
  return createHash('sha256')
    .update(DS_VOICE).update('\u0000')
    .update(DS_FORMAT).update('\u0000')
    .update('filter_markdown').update('\u0000')
    .update(text)
    .digest('hex')
}

/**
 * 单个内容块 → 可朗读文本（不可朗读的返回空串）。
 *
 * 2026-11-14 用户决策：**不读思考内容**（"太大"）。实测同一条消息里 reasoning 块
 * 比可见回复长得多 —— 念它既多花钱（按字符计费），也不是用户想听的。
 * 实现上只放行 `type === 'text'`（以及没有 type 的老结构），其余一律跳过：
 * 未知类型宁可少念，也不要把工具参数、图片占位念出来。
 */
function blockText(block) {
  if (typeof block === 'string') return block
  if (block === null || typeof block !== 'object') return ''
  const type = String(block.type ?? '').toLowerCase()
  if (type !== '' && type !== 'text') return ''
  return String(block.text ?? block.content ?? '')
}

/** 从一条 Message 里抽**可见**纯文本（排除思考、工具调用、图片等）。 */
function textOf(message) {
  if (!message) return ''
  const blocks = message.content ?? message.blocks ?? message.parts
  if (typeof blocks === 'string') return blocks
  if (Array.isArray(blocks)) {
    return blocks
      .map(blockText)
      .filter((s) => typeof s === 'string' && s.length > 0)
      .join('\n')
  }
  return typeof message.text === 'string' ? message.text : ''
}

/** 取 session 对象（兼容 store 的几种取法）。 */
function sessionOf(store, sessionId) {
  if (!store) return undefined
  for (const fn of ['get', 'session', 'load', 'find']) {
    try {
      const v = store[fn]?.(sessionId)
      if (v) return v
    } catch { /* 换下一种 */ }
  }
  return undefined
}

/** 按 messageId 找消息；找不到就取最后一条 assistant。 */
function pickMessage(session, messageId) {
  let list = []
  try { list = session?.deriveMessages?.() ?? [] } catch { list = [] }
  if (!Array.isArray(list) || list.length === 0) return undefined

  if (messageId) {
    const hit = list.find((m) => m?.id === messageId || m?.messageId === messageId)
    if (hit) return hit
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === 'assistant') return list[i]
  }
  return list[list.length - 1]
}

/** host 侧解析 DEEPSEEK_API_KEY（不下发浏览器）。 */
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

/**
 * 修补 WAV 头里的占位长度。
 *
 * DeepSeek TTS 返回的是**流式 WAV**：RIFF 的 size 与 data 块的 size 都写成 0xFFFFFFFF
 * （"长度未知"）。curl 拿到的是 200 + 合法音频字节，但浏览器解码器不认这种头，
 * `<audio>` 直接触发 error —— 表现就是"宿主明明成功、按钮却报错"。
 * 这里把两个字段补成真实长度，得到一个普通可 seek 的 WAV。
 */
const RIFF_UNKNOWN = 0xffffffff

function repairWavHeader(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 45) return bytes
  if (bytes.toString('ascii', 0, 4) !== 'RIFF') return bytes
  if (bytes.toString('ascii', 8, 12) !== 'WAVE') return bytes

  const out = Buffer.from(bytes) // 不改调用方持有的原 buffer
  if (out.readUInt32LE(4) === RIFF_UNKNOWN) out.writeUInt32LE(out.length - 8, 4)

  let offset = 12
  while (offset + 8 <= out.length) {
    const id = out.toString('ascii', offset, offset + 4)
    const chunkSize = out.readUInt32LE(offset + 4)
    if (id === 'data') {
      if (chunkSize === RIFF_UNKNOWN) out.writeUInt32LE(out.length - offset - 8, offset + 4)
      break
    }
    if (chunkSize === RIFF_UNKNOWN) break // 后面无法定位，放弃
    offset += 8 + chunkSize + (chunkSize % 2)
  }
  return out
}

/** 读缓存文件；不存在或读失败都当未命中。老文件在读取时也顺手修头（幂等）。 */
async function readCached(file) {
  try {
    return repairWavHeader(await readFile(file))
  } catch {
    return null
  }
}

/** 先写临时文件再 rename，避免并发读到半截 WAV。写入前修头，缓存里就不存坏文件。 */
async function saveCached(dir, file, bytes) {
  try {
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.tmp-${randomUUID()}`)
    await writeFile(tmp, repairWavHeader(bytes))
    await rename(tmp, file)
    return true
  } catch {
    return false
  }
}

/** 超限时按 mtime 从旧到新删，直到同时满足条数与字节上限。 */
async function pruneCache(dir) {
  let names = []
  try { names = await readdir(dir) } catch { return { removed: 0 } }
  const files = []
  for (const entry of names) {
    if (!entry.endsWith('.wav')) continue
    const full = join(dir, entry)
    try {
      const info = await stat(full)
      files.push({ full, size: info.size, mtime: info.mtimeMs })
    } catch { /* 刚被删掉 */ }
  }
  files.sort((a, b) => a.mtime - b.mtime)
  let totalBytes = files.reduce((sum, f) => sum + f.size, 0)
  let count = files.length
  let removed = 0
  for (const target of files) {
    if (count <= CACHE_MAX_FILES && totalBytes <= CACHE_MAX_BYTES) break
    try {
      await unlink(target.full)
      count -= 1
      totalBytes -= target.size
      removed += 1
    } catch { /* 忽略 */ }
  }
  return { removed }
}

/** 缓存统计（给 /cache 路由与人工核对用）。 */
async function cacheStats(dir) {
  let names = []
  try { names = await readdir(dir) } catch { return { dir, files: 0, bytes: 0 } }
  let files = 0
  let bytes = 0
  for (const entry of names) {
    if (!entry.endsWith('.wav')) continue
    try {
      const info = await stat(join(dir, entry))
      files += 1
      bytes += info.size
    } catch { /* 忽略 */ }
  }
  return { dir, files, bytes }
}

/** 统一出口：带 cache 命中标记，方便 curl 一眼看出是命中还是新合成。 */
function audioResponse(bytes, cache) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'audio/wav',
      'content-length': String(bytes.length),
      'cache-control': 'private, max-age=86400',
      'x-read-aloud-cache': cache,
    },
  })
}

export function apply(ctx) {
  const dir = cacheDirPath()

  // 本次 DSH 存活期内有效：启动先清一次，退出再清一次。
  // （上次异常退出留下的文件在这里被兜住，所以不依赖退出钩子一定执行。）
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch { /* 清不掉就先用着 */ }

  if (!exitHookInstalled) {
    exitHookInstalled = true
    const cleanup = () => {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    process.once('exit', cleanup)
    // Electron 被 Ctrl+C / 关闭时也可能走这里；重复删是幂等的
    for (const signal of ['SIGINT', 'SIGTERM']) {
      try { process.once(signal, () => { cleanup(); process.exit(0) }) } catch { /* ignore */ }
    }
  }

  // 路由注册会撞名：热重载时新 fiber 先跑、旧 fiber 后销毁，`register` 直接抛
  // 「duplicate prefix route」。
  //
  // 2026-11-14 实测结论（别被下面的重试误导）：**重试救不回来**。旧 fiber 的 dispose
  // 是按路径删路由的，新 fiber 哪怕等旧 fiber 释放后注册成功，旧 fiber 随后一删，
  // 路由照样消失。所以这个插件改了宿主代码**只能重启 DSH**；重试只是让失败方式温和一点。
  ctx.effect(() => {
    let disposed = false
    let disposal = null
    const register = async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (disposed) return
        try {
          disposal = ctx.webServer.register({
            kind: 'prefix',
            path: ROUTE,
            resource: async (request) => {
        const url = new URL(request.url)
        const pathname = url.pathname

        // 兼容路由：client 早期版本用它查播放状态
        if (pathname.endsWith('/state')) {
          return Response.json({ speaking: false })
        }
        // 兼容路由：client 现在用 audio.pause()，这里保留以免旧缓存页面 404
        if (pathname.endsWith('/stop')) {
          return Response.json({ ok: true })
        }
        // 缓存统计 / 清空
        if (pathname.endsWith('/cache')) {
          if (url.searchParams.get('clear') === '1') {
            let removed = 0
            try {
              for (const entry of await readdir(dir)) {
                if (!entry.endsWith('.wav')) continue
                try { await unlink(join(dir, entry)); removed += 1 } catch { /* 忽略 */ }
              }
            } catch { /* 目录不存在 */ }
            return Response.json({ ok: true, cleared: removed, ...(await cacheStats(dir)) })
          }
          return Response.json({ ok: true, ...(await cacheStats(dir)) })
        }

        const sessionId = url.searchParams.get('sessionId') ?? ''
        const messageId = url.searchParams.get('messageId') ?? ''

        const store = ctx.get('sessions')
        const session = sessionOf(store, sessionId)
        if (!session) {
          return Response.json({ ok: false, error: 'session_not_found', sessionId }, { status: 404 })
        }

        const text = textOf(pickMessage(session, messageId)).trim()
        if (text.length === 0) {
          return Response.json({ ok: false, error: 'no_readable_text', messageId }, { status: 422 })
        }

        // ① 先看磁盘缓存 —— 命中就完全不碰网络，重复点、重复句都不再计费
        const key = cacheKey(text)
        const file = join(dir, `${key}.wav`)
        const cached = await readCached(file)
        if (cached !== null && cached.length > 0) {
          return audioResponse(cached, 'hit')
        }

        // ② 未命中才解析 key 并调上游
        const apiKey = await resolveKey(ctx)
        if (apiKey.length === 0) {
          return Response.json(
            { ok: false, error: 'missing_api_key', hint: '在 设置→模型 里配置 DEEPSEEK_API_KEY' },
            { status: 503 },
          )
        }

        try {
          const upstream = await fetch(DS_TTS, {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + apiKey,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              text,
              voice_id: DS_VOICE,
              format: DS_FORMAT,
              filter_markdown: true,
            }),
          })

          if (!upstream.ok) {
            const detail = await upstream.text().catch(() => '')
            return Response.json(
              { ok: false, error: 'tts_upstream_' + upstream.status, detail: detail.slice(0, 300) },
              { status: 502 },
            )
          }

          // 读完再回：WAV 体量小（一条消息几百 KB），换来「落盘 + 回包」的确定性。
          const bytes = Buffer.from(await upstream.arrayBuffer())
          if (bytes.length === 0) {
            return Response.json({ ok: false, error: 'tts_empty_audio' }, { status: 502 })
          }
          await saveCached(dir, file, bytes)
          void pruneCache(dir)
          // 回包也要用修过头的字节：上游给的是占位长度，浏览器不认
          return audioResponse(repairWavHeader(bytes), 'miss')
        } catch (error) {
          return Response.json(
            { ok: false, error: 'tts_unreachable: ' + String(error?.message ?? error) },
            { status: 502 },
          )
        }
            },
          })
          return
        } catch (error) {
          if (!/duplicate|already/i.test(String(error?.message ?? error))) throw error
          await new Promise((resolve) => setTimeout(resolve, 150))
        }
      }
    }
    void register().catch(() => { /* 路由不可用时静默，不影响其它插件 */ })
    return () => {
      disposed = true
      try { disposal?.() } catch { /* 已释放 */ }
    }
  }, 'dsh-read-aloud: route')
}
