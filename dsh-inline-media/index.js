/**
 * @dsh-external/dsh-inline-media —— host 半。
 *
 * 职责只有一件事：把本地媒体文件按 HTTP Range 流出去，供客户端 <video>/<audio>/<img>
 * 直接播放。不接管任何渲染，不注册 slot —— 渲染由 client 半在 DOM 层完成。
 *
 * 安全：只放行白名单后缀、必须是绝对路径、必须是普通文件、单文件上限 512 MiB。
 * 不限制目录（本机单用户场景），但后缀白名单能挡住任意文件读取。
 */
import { createReadStream, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { extname, isAbsolute, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = '@dsh-external/dsh-inline-media'
export const inject = ['webServer']

const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
}

const MAX_BYTES = 512 * 1024 * 1024
const ROUTE = '/inline-media'

/**
 * 按文件头嗅探类型。
 *
 * 为什么需要：模型/宿主引用图片时常常给的是 **附件对象路径**
 * （`C:\Users\...\.dsh\attachments\v1\objects\f0\f049ad...`）—— 没有后缀。
 * 只按后缀白名单会让这类路径 404，于是 Markdown 图片必然「加载失败」。
 * 嗅探只看前 32 字节的魔数，不解析内容。
 */
function sniffType(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const b = Buffer.alloc(32)
    const n = readSync(fd, b, 0, 32, 0)
    if (n < 4) return null
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
    const h6 = b.subarray(0, 6).toString('latin1')
    if (h6 === 'GIF87a' || h6 === 'GIF89a') return 'image/gif'
    const h4 = b.subarray(0, 4).toString('latin1')
    if (h4 === 'RIFF') {
      const kind = b.subarray(8, 12).toString('latin1')
      if (kind === 'WEBP') return 'image/webp'
      if (kind === 'WAVE') return 'audio/wav'
      if (kind === 'AVI ') return 'video/x-msvideo'
    }
    if (b.subarray(4, 8).toString('latin1') === 'ftyp') {
      const brand = b.subarray(8, 12).toString('latin1')
      if (brand === 'avif' || brand === 'avis') return 'image/avif'
      return 'video/mp4'
    }
    if (h4 === 'OggS') return 'audio/ogg'
    if (h4 === 'fLaC') return 'audio/flac'
    if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'audio/mpeg'
    if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg'
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm'
    return null
  } catch {
    return null
  } finally {
    try { if (fd !== undefined) closeSync(fd) } catch { /* ignore */ }
  }
}

function sendText(res, code, text) {
  const body = Buffer.from(String(text), 'utf8')
  res.writeHead(code, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.length),
  })
  res.end(body)
}

/** 解析 Range 头；返回 { start, end } 或 null（不合法/不支持多段时退回全量）。 */
function parseRange(header, size) {
  if (typeof header !== 'string') return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null
  const [, rawStart, rawEnd] = m
  if (rawStart === '' && rawEnd === '') return null
  let start
  let end
  if (rawStart === '') {
    // bytes=-N → 末尾 N 字节
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Number(rawEnd)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start < 0 || end >= size || start > end) return null
  return { start, end }
}

function resolveMediaPath(url) {
  const raw = url.searchParams.get('path')
  if (!raw) return { error: 'missing path' }
  const decoded = raw.trim()
  if (!decoded) return { error: 'empty path' }
  if (!isAbsolute(decoded)) return { error: 'path must be absolute' }
  let stat
  try {
    stat = statSync(decoded)
  } catch (error) {
    return { error: 'cannot stat: ' + (error?.code ?? String(error)) }
  }
  if (!stat.isFile()) return { error: 'not a regular file' }
  if (stat.size > MAX_BYTES) return { error: 'file too large' }
  const suffix = extname(decoded).toLowerCase()
  // 后缀优先；无后缀（附件对象路径）按魔数嗅探 —— 不再因为没有扩展名就 404
  const type = CONTENT_TYPES[suffix] || sniffType(decoded)
  if (!type) return { error: 'unsupported extension: ' + suffix }
  return { path: normalize(decoded), size: stat.size, type }
}

/** 直链 URL：只允许 http/https，302 交给浏览器跟随（媒体元素支持重定向，且不受 CORS 限制）。 */
function resolveMediaSrc(url) {
  const raw = url.searchParams.get('src')
  if (!raw) return null
  const decoded = raw.trim()
  if (!decoded) return { error: 'empty src' }
  if (!/^https?:\/\//i.test(decoded)) return { error: 'src must be http(s) url' }
  let u
  try { u = new URL(decoded) } catch { return { error: 'bad url' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'unsupported protocol' }
  return { redirect: u.toString() }
}

// ---------- HLS 代理：m3u8 + 分片 ----------
// 为什么必须代理而不能 302：
//   1) hls.js 用 XHR/fetch 拉 m3u8 与分片 → 受 CORS 限制（<video> 不受，但 hls.js 受）
//   2) B站 等站点检查 Referer，裸请求 403
//   3) m3u8 里是相对路径，必须重写成绝对 URL 才能逐个代理
const HLS_REF_FALLBACK = 'https://www.bilibili.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** 把播放列表里的一条 URL 改写成走本代理 */
function proxify(rawUrl, base, ref) {
  let abs
  try { abs = new URL(rawUrl, base).toString() } catch { return rawUrl }
  return ROUTE + '?hls=' + encodeURIComponent(abs) + '&ref=' + encodeURIComponent(ref)
}

/** 重写 m3u8：分片/子列表逐行替换，#EXT-X-KEY/#EXT-X-MAP 的 URI 属性单独处理 */
function rewritePlaylist(text, baseUrl, ref) {
  const base = new URL(baseUrl)
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim()
    if (!t) return line
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_m, u) => 'URI="' + proxify(u, base, ref) + '"')
    }
    return proxify(t, base, ref)
  }).join('\n')
}

/** 返回本地 hls.min.js（供 client 用 <script> 加载，不依赖 CDN） */
function sendHlsAsset(res) {
  let buf
  try {
    buf = readFileSync(hlsAssetUrl())
  } catch (e) {
    sendText(res, 500, 'hls.js missing: ' + (e?.code ?? String(e)))
    return
  }
  res.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'public, max-age=86400',
  })
  res.end(buf)
}

/** 拉 m3u8 或分片；播放列表重写，分片透传（含 Range） */
async function proxyHls(req, res, url) {
  const target = (url.searchParams.get('hls') || '').trim()
  const ref = (url.searchParams.get('ref') || '').trim() || HLS_REF_FALLBACK
  if (!/^https?:\/\//i.test(target)) { sendText(res, 400, 'hls must be http(s) url'); return }
  const headers = { 'user-agent': UA, referer: ref }
  if (req.headers.range) headers.range = req.headers.range

  let upstream
  try {
    upstream = await fetch(target, { headers, redirect: 'follow' })
  } catch (e) {
    sendText(res, 502, 'upstream failed: ' + (e?.message ?? String(e)))
    return
  }

  const ct = upstream.headers.get('content-type') || ''
  const isPlaylist = /mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(target)

  if (isPlaylist) {
    const text = await upstream.text()
    const body = Buffer.from(rewritePlaylist(text, target, ref), 'utf8')
    res.writeHead(upstream.status, {
      'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    res.end(body)
    return
  }

  // 分片 / 密钥 / init 段：状态与范围原样透传
  const out = {}
  for (const [k, v] of upstream.headers) {
    if (['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'].includes(k)) out[k] = v
  }
  out['access-control-allow-origin'] = '*'
  if (!out['cache-control']) out['cache-control'] = 'private, max-age=300'
  res.writeHead(upstream.status, out)
  if (req.method === 'HEAD' || !upstream.body) { res.end(); return }
  const { Readable } = await import('node:stream')
  Readable.fromWeb(upstream.body)
    .on('error', () => { try { res.destroy() } catch { /* ignore */ } })
    .pipe(res)
}

/**
 * 本地 hls.js 的 URL —— **懒计算**。
 *
 * 绝不能写成模块顶层的 `const HLS_ASSET = fileURLToPath(new URL(..., import.meta.url))`：
 * 顶层求值一旦失败（import.meta.url 在该加载上下文不可用 / asar 内解析异常），
 * 整个模块的导出会变成空对象，宿主直接报
 *   invalid plugin, expect function or object with an "apply" method, received object
 * 并把 web-boot 打成崩溃日志（2026-11-09 实际踩过）。
 */
function hlsAssetUrl() {
  return new URL('./lib/hls.min.js', import.meta.url)
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'method not allowed')
        return
      }
      let url
      try {
        url = new URL(req.url ?? ROUTE, 'http://127.0.0.1')
      } catch {
        sendText(res, 400, 'bad url')
        return
      }
      // 直链模式：?src=<http(s) url> → 302 交给浏览器自行拉流（不代理：避免大文件、合规与超时）
      // hls.js 资产（client 用 <script src> 加载，不依赖 CDN）
      if (url.searchParams.has('asset')) { sendHlsAsset(res); return }
      // HLS 代理：m3u8 重写 + 分片透传 + Referer 绕过防盗链
      if (url.searchParams.get('hls')) { await proxyHls(req, res, url); return }
      const remote = resolveMediaSrc(url)
      if (remote) {
        if (remote.error) { sendText(res, 400, remote.error); return }
        res.writeHead(302, {
          location: remote.redirect,
          'cache-control': 'private, max-age=60',
        })
        res.end()
        return
      }
      const resolved = resolveMediaPath(url)
      if (resolved.error) {
        sendText(res, 404, resolved.error)
        return
      }
      const { path, size, type } = resolved
      const range = parseRange(req.headers.range, size)

      if (range) {
        const { start, end } = range
        res.writeHead(206, {
          'content-type': type,
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${size}`,
          'accept-ranges': 'bytes',
          // 不能 no-cache：那样浏览器每个 seek 都要重新请求，向后拖动会因请求慢而失败。
          // 用 private+max-age 让已下载片段可复用（与 media-preview 的策略一致）。
          'cache-control': 'private, max-age=60',
        })
        if (req.method === 'HEAD') { res.end(); return }
        createReadStream(path, { start, end })
          .on('error', () => { try { res.destroy() } catch { /* ignore */ } })
          .pipe(res)
        return
      }

      res.writeHead(200, {
        'content-type': type,
        'content-length': String(size),
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=60',
      })
      if (req.method === 'HEAD') { res.end(); return }
      createReadStream(path)
        .on('error', () => { try { res.destroy() } catch { /* ignore */ } })
        .pipe(res)
    },
  }), 'inline-media: ranged file route')
}
