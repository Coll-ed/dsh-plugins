/**
 * @dsh-external/dsh-search-plus
 *
 * 搜索增强：web_search 落地后，自动抓取结果页里的图片 / 视频，把「可访问的直链」
 * 追加进工具结果，模型当场就能看见有哪些媒体可用。
 *
 * 机制（已验证）：`tools/execute` 是 Waterfall，`next()` 返回的**已经是最终结果对象**
 * `{ content: [{type:'text', text}], isError? }`，不是工具原始 value。
 * 所以附加内容只需往后 push 一个 content block —— 不受任何工具 render 影响。
 *
 * 边界（按用户定口）：
 *  - 只认 HTTP 上真能取到的直链：<img>、srcset、og:image、<video>/<source>、og:video、
 *    文本里的裸 .jpg/.png/.gif/.webp/.mp4/.webm/.m3u8。
 *  - DASH + 签名的站点（B站/抖音/YouTube）拿不到 —— 不在这里装能拿到。
 *
 * 零依赖：不 import 任何包（裸名解析失败会让整条 profile 回滚）。
 */

export const name = '@dsh-external/dsh-search-plus'
export const inject = ['tools']

// ── 配置（宿主 settings 会按这里的默认值渲染；不导出 Schema，避免 null 崩 describe）──
const DEFAULTS = {
  enabled: true,
  maxPages: 3,
  maxPerPage: 6,
  pageTimeoutMs: 4000,
  totalBudgetMs: 14000,
  imageCount: 2,
}

// ── 常量 ────────────────────────────────────────────────────────────────────
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const IMG_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg)(?:[?#]|$)/i
const VID_EXT = /\.(mp4|webm|mov|m4v|m3u8|ogv)(?:[?#]|$)/i

/** 明显不是正文页面的站点（搜索站自身、广告） */
const SKIP_HOST = /(^|\.)(deepseek\.com|google\.[a-z.]+|bing\.com|baidu\.com|doubleclick\.net|googleadservices\.com)$/i
const SKIP_PATH = /\/(favicon|spinner|placeholder|blank|pixel|1x1)\b/i

// ── 小工具 ──────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x2f;/gi, '/')
}

function absolute(raw, base) {
  const v = decodeEntities(String(raw || '').trim())
  if (!v) return ''
  if (/^(data|javascript|about|blob|mailto):/i.test(v)) return ''
  try {
    const u = new URL(v, base)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.href
  } catch {
    return ''
  }
}

/** 取标签上的某个属性（双引号 / 单引号 / 无引号都吃） */
function attrOf(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  if (!m) return ''
  return m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] || ''
}

function looksTiny(url) {
  return SKIP_PATH.test(url) || /(^|[^\w])(1x1|tracking|spacer|transparent)\.(gif|png)/i.test(url)
}

function pushUnique(arr, url, cap) {
  if (!url || arr.length >= cap || arr.includes(url)) return
  arr.push(url)
}

// ── 页面解析 ────────────────────────────────────────────────────────────────
/** 装饰性资源：图标 / logo / 头像 / 占位符 —— 不删，只降到队尾 */
const DECOR = /(logo|icon|favicon|avatar|sprite|badge|emoji|placeholder|skeleton|qrcode|qr_?code|addtohome|share-?icon|topapp|common_nav)/i

/** 文件名里写死的小尺寸（sina_114x114_v1.png 这类）当装饰处理 */
function looksSmall(url) {
  const m = /(\d{1,4})[xX](\d{1,4})/.exec(url)
  if (!m) return false
  const w = Number(m[1])
  const h = Number(m[2])
  return w > 0 && h > 0 && w <= 200 && h <= 200 && w === h
}

export function extractMedia(html, baseUrl, cap) {
  const hero = [] // og:image / twitter:image —— 站点自己声明的主图，最可信
  const body = [] // 正文 <img>
  const decor = [] // 图标类
  const videos = []

  const push = (bucket, url) => {
    if (!url || looksTiny(url)) return
    // 同一个 URL 不进两个桶
    if (hero.includes(url) || body.includes(url) || decor.includes(url)) return
    bucket.push(url)
  }

  // 1) og:image / twitter:image / og:video（先扫 meta，主图排最前）
  const metaTags = html.match(/<meta\b[^>]*>/gi) || []
  for (const tag of metaTags) {
    const prop = (attrOf(tag, 'property') || attrOf(tag, 'name')).toLowerCase()
    const content = attrOf(tag, 'content')
    if (!content) continue
    if (prop === 'og:image' || prop === 'og:image:url' || prop === 'og:image:secure_url' || prop === 'twitter:image') {
      const abs = absolute(content, baseUrl)
      // 有些站点把 og:image 指向自家 logo（ithome 就是），别让它占主图位
      if (abs) {
        const isDecor = DECOR.test(abs) || looksSmall(abs) || /\.svg(?:[?#]|$)/i.test(abs)
        push(isDecor ? decor : hero, abs)
      }
    }
    if (
      prop === 'og:video' ||
      prop === 'og:video:url' ||
      prop === 'og:video:secure_url' ||
      prop === 'twitter:player:stream'
    ) {
      const abs = absolute(content, baseUrl)
      if (abs && !videos.includes(abs)) videos.push(abs)
    }
  }

  // 2) <img>：src / data-src / data-original / data-lazy-src
  const imgTags = html.match(/<img\b[^>]*>/gi) || []
  for (const tag of imgTags) {
    let picked = ''
    for (const key of ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-actualsrc']) {
      const raw = attrOf(tag, key)
      if (!raw) continue
      const abs = absolute(raw, baseUrl)
      if (abs) {
        picked = abs
        break
      }
    }
    // srcset：取最后一档（通常最大图）
    const srcset = attrOf(tag, 'srcset')
    if (srcset) {
      const parts = srcset.split(',').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean)
      const last = parts[parts.length - 1]
      const abs = last ? absolute(last, baseUrl) : ''
      if (abs && !picked) picked = abs
    }
    if (!picked) continue
    const isDecor = DECOR.test(picked) || looksSmall(picked) || /\.svg(?:[?#]|$)/i.test(picked)
    push(isDecor ? decor : body, picked)
  }

  // 3) <video src> / <source src>
  const vidTags = html.match(/<(?:video|source)\b[^>]*>/gi) || []
  for (const tag of vidTags) {
    const raw = attrOf(tag, 'src')
    const abs = raw ? absolute(raw, baseUrl) : ''
    if (abs && !videos.includes(abs)) videos.push(abs)
  }

  // 4) 全文裸链（JSON 内嵌 / JS 变量里的直链也吃）
  const inline = html.match(/https?:\/\/[^\s"'<>()\\]+/gi) || []
  for (const raw of inline) {
    if (VID_EXT.test(raw)) {
      if (!videos.includes(raw)) videos.push(raw)
    } else if (IMG_EXT.test(raw)) {
      push(DECOR.test(raw) || /\.svg(?:[?#]|$)/i.test(raw) ? decor : body, raw)
    }
  }

  // 主图 → 正文 → 装饰，截断到 cap
  const images = [...hero, ...body, ...decor].slice(0, cap)
  // strong = 不含装饰的那部分，配图只从这里挑（不然会选到 logo / 搜索图标）
  const strong = [...hero, ...body].slice(0, cap)
  return { images, strong, videos: videos.slice(0, cap) }
}

async function fetchPage(url, timeoutMs) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    })
    if (!res.ok) return null
    const ct = String(res.headers.get('content-type') || '').toLowerCase()
    if (ct && !ct.includes('html') && !ct.includes('xml') && !ct.includes('text/plain')) return null
    const html = await res.text()
    return { finalUrl: res.url || url, html: html.slice(0, 1500000) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// ── 结果装配 ────────────────────────────────────────────────────────────────
function renderBlock(pages, cap) {
  const lines = ['【网页媒体 · 自动提取】']
  for (const p of pages) {
    const n = p.media.images.length
    const m = p.media.videos.length
    if (n === 0 && m === 0) continue
    lines.push(`${p.url}  (图${n}/视${m})`)
    for (const u of p.media.images.slice(0, cap)) lines.push(`  img  ${u}`)
    for (const u of p.media.videos.slice(0, cap)) lines.push(`  vid  ${u}`)
  }
  if (lines.length === 1) return ''
  lines.push('（直链仅供取用；DASH/签名流不在提取范围内）')
  return lines.join('\n')
}

/** 从 content blocks 的文本里捞出所有 http(s) URL */
function urlsFromContent(content) {
  const blocks = Array.isArray(content) ? content : []
  const out = []
  for (const b of blocks) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') continue
    const found = b.text.match(/https?:\/\/[^\s"'<>()[\]，。；、）】]+/gi) || []
    for (const raw of found) {
      const clean = raw.replace(/[.,;:!?]+$/, '')
      if (clean && !out.includes(clean)) out.push(clean)
    }
  }
  return out
}

async function gatherMedia(urls, cfg) {
  const cap = Math.max(1, cfg.maxPerPage | 0)
  const direct = { url: '(结果中的直链)', media: { images: [], videos: [] } }
  const pageUrls = []

  for (const u of urls) {
    if (VID_EXT.test(u)) pushUnique(direct.media.videos, u, cap)
    else if (IMG_EXT.test(u)) pushUnique(direct.media.images, u, cap)
    else {
      try {
        const parsed = new URL(u)
        if (SKIP_HOST.test(parsed.hostname)) continue
      } catch {
        continue
      }
      if (!pageUrls.includes(u)) pageUrls.push(u)
    }
  }

  const picked = pageUrls.slice(0, Math.max(0, cfg.maxPages | 0))
  const fetched = await Promise.all(
    picked.map(async (u) => {
      const page = await fetchPage(u, Math.max(1000, cfg.pageTimeoutMs | 0))
      if (!page) return null
      const media = extractMedia(page.html, page.finalUrl, cap)
      // 只统计正文图，装饰图（logo/图标）不算「这个页面有料」
      if (media.strong.length === 0 && media.videos.length === 0) return null
      return { url: u, media }
    }),
  )

  const pages = []
  if (direct.media.images.length || direct.media.videos.length) pages.push(direct)
  for (const p of fetched) if (p) pages.push(p)
  return pages
}

function mergeConfig(raw) {
  const cfg = { ...DEFAULTS }
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(DEFAULTS)) {
      if (raw[k] !== undefined && raw[k] !== null) cfg[k] = raw[k]
    }
  }
  return cfg
}

// ── 插件本体 ────────────────────────────────────────────────────────────────
export function apply(ctx, config) {
  const cfg = mergeConfig(config)
  const trace = [] // 自检：最近经过 post-execute 的 web_search 记录

  // ① 自动触发：web_search 结果定稿后追加媒体块。
  // 位置必须是 tools/post-execute —— 官方契约：tools/execute 只负责执行，
  // 结果的 content/value replacement 在 post-execute 才 authoritative。
  // 照 spill-policy 的写法：decision.content ?? result.content，返回 {kind:'accept', content}。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const toolName = String((exec && exec.name) || '(unknown)')
    const rec = { name: toolName, at: new Date().toISOString(), added: false }
    try {
      if (!cfg.enabled) return decision
      if (toolName !== 'web_search') return decision
      if (decision.kind !== 'accept') return decision
      if (Object.hasOwn(decision, 'value')) {
        // value 型决定不能换成 content（契约上二者互斥）
        trace.push({ ...rec, note: 'value-decision' })
        if (trace.length > 60) trace.shift()
        return decision
      }

      const content = decision.content ?? (result && result.content)
      if (!Array.isArray(content) || content.length === 0) {
        trace.push({ ...rec, note: 'no content' })
        if (trace.length > 60) trace.shift()
        return decision
      }

      const urls = urlsFromContent(content)
      rec.urls = urls.length
      if (urls.length === 0) {
        trace.push({ ...rec, note: 'no urls' })
        if (trace.length > 60) trace.shift()
        return decision
      }

      // 总预算兜底：抓不完就放弃附加，绝不让搜索慢到不可用
      let timer
      const budget = new Promise((resolve) => {
        timer = setTimeout(() => resolve([]), Math.max(500, cfg.totalBudgetMs | 0))
      })
      let pages = []
      try {
        pages = await Promise.race([gatherMedia(urls, cfg), budget])
      } finally {
        clearTimeout(timer)
      }
      if (!Array.isArray(pages) || pages.length === 0) {
        trace.push({ ...rec, note: 'no media' })
        if (trace.length > 60) trace.shift()
        return decision
      }

      const block = renderBlock(pages, Math.max(1, cfg.maxPerPage | 0))
      if (!block) {
        trace.push({ ...rec, note: 'empty block' })
        if (trace.length > 60) trace.shift()
        return decision
      }

      rec.added = true
      rec.block = block.slice(0, 120)
      trace.push(rec)
      if (trace.length > 60) trace.shift()

      // 配图直接用网络地址内嵌 —— 不下载、不落盘、不进历史字节。
      // [[play:URL]] 由 dsh-inline-media 就地换成有边界的容器（max-width 520），
      // 不会像裸 markdown 图片那样顶开版面。
      let imageNote = ''
      const want = Math.min(4, Math.max(0, Number(cfg.imageCount) || 0))
      if (want > 0) {
        const picks = []
        const pickFrom = (list) => {
          for (const u of list || []) {
            if (picks.length >= want) return
            if (/\.svg(?:[?#]|$)/i.test(u)) continue
            if (!picks.includes(u)) picks.push(u)
          }
        }
        // 先扫全部页面的正文图，没有才退到含装饰的完整列表
        for (const p of pages) pickFrom(p.media.strong)
        if (picks.length === 0) for (const p of pages) pickFrom(p.media.images)
        rec.images = picks.length
        if (picks.length > 0) {
          imageNote = '\n\n配图：\n' + picks.map((u) => `[[play:${u}]]`).join('\n')
        }
      }

      return { kind: 'accept', content: [...content, { type: 'text', text: block + imageNote }] }
    } catch (e) {
      trace.push({ ...rec, note: 'ERR', error: String((e && e.message) || e) })
      if (trace.length > 60) trace.shift()
      return decision
    }
  }, { prepend: true })


  // ② 手动抓取：给一个 URL，只提媒体
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.effect(
      () =>
        ctx.tools.register({
          name: 'extract_media',
          description: '抓取指定网页里可用的图片/视频直链（不处理 DASH/签名流）。',
          parameters: {
            url: { type: 'string', required: true, description: '页面 URL' },
            max: { type: 'number', description: '每类最多返回几条，默认 8' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute(args) {
            const cap = Math.min(30, Math.max(1, Number(args && args.max) || 8))
            const url = String((args && args.url) || '')
            if (!url) return '缺少 url 参数'
            const page = await fetchPage(url, Math.max(3000, (cfg.pageTimeoutMs | 0) * 2))
            if (!page) return `抓取失败：${url}`

            const media = extractMedia(page.html, page.finalUrl, cap)
            const lines = [`页面: ${url}`]
            if (page.finalUrl !== url) lines.push(`跳转: ${page.finalUrl}`)
            lines.push(`图片 ${media.images.length} 条`)
            for (const u of media.images) lines.push(`  ${u}`)
            lines.push(`视频 ${media.videos.length} 条`)
            for (const u of media.videos) lines.push(`  ${u}`)
            if (media.images.length === 0 && media.videos.length === 0) {
              lines.push('（页面里没有可直接访问的媒体直链）')
            }
            return lines.join('\n')
          },
        }),
      '@dsh-external/dsh-search-plus: extract_media',
    )

    // ③ 自检：hook 到底收到了哪些工具名、有没有成功附加
    ctx.effect(
      () =>
        ctx.tools.register({
          name: 'search_plus_status',
          description: '查看搜索增强最近的触发记录（排障用）。',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value) }],
          },
          async execute() {
            const lines = [
              `enabled      : ${cfg.enabled}`,
              `maxPages     : ${cfg.maxPages}`,
              `maxPerPage   : ${cfg.maxPerPage}`,
              `imageCount   : ${cfg.imageCount}（配图走 [[play:URL]]，不下载）`,
              `trace (最近 ${trace.length} 次工具执行)：`,
            ]
            if (trace.length === 0) lines.push('  (空 —— hook 一次都没被调用)')
            for (const t of trace.slice(-20)) {
              const flag = t.added ? 'ADDED' : t.note ? `-(${t.note})` : '-'
              const extra = [
                t.keys ? `keys=${t.keys}` : '',
                t.urls !== undefined ? `urls=${t.urls}` : '',
                t.images !== undefined ? `imgs=${t.images}` : '',
                t.blocks ? `blocks=${t.blocks}` : '',
                t.contentPatched !== undefined ? `patched=${t.contentPatched}` : '',
                t.summarySet ? 'summary=OK' : '',
                t.summaryErr ? `summaryErr=${t.summaryErr}` : '',
                t.error ? `ERR=${t.error}` : '',
              ].filter(Boolean).join(' ')
              lines.push(`  ${t.at}  ${t.name}  ${flag}${extra ? '  ' + extra : ''}`)
            }
            return lines.join('\n')
          },
        }),
      '@dsh-external/dsh-search-plus: status',
    )
  }
}
