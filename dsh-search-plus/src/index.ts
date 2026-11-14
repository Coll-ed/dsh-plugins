/**
 * @dsh-external/dsh-search-plus
 *
 * 搜索增强：web_search 落地后，自动抓取结果页里的图片 / 视频，把「可访问的直链」
 * 追加进工具结果，模型当场就能看见有哪些媒体可用。
 *
 * 机制（已验证）：`tools/execute` 是 Waterfall，`next()` 返回的**已经是最终结果对象**
 * `{ content: [{type:'text', text}], isError? }`，不是工具原始 value。
 * 所以附加内容只需往后 push 一个 content block——不受任何工具 render 影响。
 *
 * 边界（按用户定口）：
 *  - 只认 HTTP 上真能取到的直链：<img>、srcset、og:image、<video>/<source>、og:video、
 *    文本里的裸 .jpg/.png/.gif/.webp/.mp4/.webm/.m3u8。
 *  - DASH + 签名的站点（B站/抖音/YouTube）拿不到 —— 不在这里装能拿到。
 */
import type { Context } from 'cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from 'schemastery'

export const name = '@dsh-external/dsh-search-plus'
export const inject = ['tools']

export interface Config {
  enabled: boolean
  maxPages: number
  maxPerPage: number
  pageTimeoutMs: number
  totalBudgetMs: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  maxPages: z.number().default(2),
  maxPerPage: z.number().default(6),
  pageTimeoutMs: z.number().default(4000),
  totalBudgetMs: z.number().default(7000),
})

// ── 常量 ────────────────────────────────────────────────────────────────────
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const IMG_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg)(?:[?#]|$)/i
const VID_EXT = /\.(mp4|webm|mov|m4v|m3u8|ogv)(?:[?#]|$)/i

/** 明显不是正文页面的 URL（搜索站自身、追踪、静态资源） */
const SKIP_HOST = /(^|\.)(deepseek\.com|google\.com|bing\.com|baidu\.com|doubleclick\.net|googleadservices\.com)$/i
const SKIP_PATH = /\/(favicon|spinner|placeholder|blank|pixel|1x1)\b/i

// ── 小工具 ──────────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x2f;/gi, '/')
}

function absolute(raw: string, base: string): string {
  const v = decodeEntities(raw.trim())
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

/** 取标签上的某个属性（三种引号写法都吃） */
function attrOf(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  if (!m) return ''
  return m[1] ?? m[2] ?? m[3] ?? ''
}

function looksTiny(url: string): boolean {
  return SKIP_PATH.test(url) || /(^|\W)(1x1|tracking|spacer|transparent)\.(gif|png)/i.test(url)
}

// ── 页面解析 ────────────────────────────────────────────────────────────────
export interface MediaSet {
  images: string[]
  videos: string[]
}

function pushUnique(arr: string[], url: string, cap: number): void {
  if (!url || arr.length >= cap) return
  if (arr.includes(url)) return
  arr.push(url)
}

/** 从一段 HTML 里抽媒体直链 */
export function extractMedia(html: string, baseUrl: string, cap: number): MediaSet {
  const images: string[] = []
  const videos: string[] = []

  // 1) <img>：src / data-src / data-original / data-lazy-src
  const imgTags = html.match(/<img\b[^>]*>/gi) ?? []
  for (const tag of imgTags) {
    for (const key of ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-actualsrc']) {
      const raw = attrOf(tag, key)
      if (!raw) continue
      const abs = absolute(raw, baseUrl)
      if (abs && !looksTiny(abs)) pushUnique(images, abs, cap)
      if (abs) break
    }
    // srcset：取最后一个（通常最大）
    const srcset = attrOf(tag, 'srcset')
    if (srcset) {
      const parts = srcset.split(',').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean)
      const last = parts[parts.length - 1]
      const abs = last ? absolute(last, baseUrl) : ''
      if (abs && !looksTiny(abs)) pushUnique(images, abs, cap)
    }
  }

  // 2) og:image / twitter:image
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? []
  for (const tag of metaTags) {
    const prop = (attrOf(tag, 'property') || attrOf(tag, 'name')).toLowerCase()
    const content = attrOf(tag, 'content')
    if (!content) continue
    if (prop === 'og:image' || prop === 'og:image:url' || prop === 'twitter:image') {
      const abs = absolute(content, baseUrl)
      if (abs) pushUnique(images, abs, cap)
    }
    if (prop === 'og:video' || prop === 'og:video:url' || prop === 'og:video:secure_url' || prop === 'twitter:player:stream') {
      const abs = absolute(content, baseUrl)
      if (abs) pushUnique(videos, abs, cap)
    }
  }

  // 3) <video src> / <source src>（source 在 video 内，单独抓也够）
  const vidTags = html.match(/<(?:video|source)\b[^>]*>/gi) ?? []
  for (const tag of vidTags) {
    const raw = attrOf(tag, 'src')
    const abs = raw ? absolute(raw, baseUrl) : ''
    if (abs) pushUnique(videos, abs, cap)
  }

  // 4) 全文裸链（JSON 内嵌 / JS 变量里的直链也吃）
  const inline = html.match(/https?:\/\/[^\s"'<>()\\]+/gi) ?? []
  for (const raw of inline) {
    if (VID_EXT.test(raw)) pushUnique(videos, raw, cap)
    else if (IMG_EXT.test(raw) && !looksTiny(raw)) pushUnique(images, raw, cap)
  }

  return { images, videos }
}

async function fetchPage(
  url: string,
  timeoutMs: number,
): Promise<{ finalUrl: string; html: string } | null> {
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
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct && !ct.includes('html') && !ct.includes('xml') && !ct.includes('text/plain')) return null
    const html = await res.text()
    return { finalUrl: res.url || url, html: html.slice(0, 1_500_000) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// ── 结果装配 ────────────────────────────────────────────────────────────────
interface PageMedia {
  url: string
  media: MediaSet
}

function renderBlock(pages: PageMedia[], cap: number): string {
  const lines: string[] = ['【网页媒体 · 自动提取】']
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

/** 从工具结果文本里捞出所有 http(s) URL */
function urlsFromResult(result: any): string[] {
  const blocks: any[] = Array.isArray(result?.content) ? result.content : []
  const out: string[] = []
  for (const b of blocks) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') continue
    const found = b.text.match(/https?:\/\/[^\s"'<>()[\]，。；、）】]+/gi) ?? []
    for (const raw of found) {
      const clean = raw.replace(/[.,;:!?]+$/, '')
      if (!out.includes(clean)) out.push(clean)
    }
  }
  return out
}

async function gatherMedia(
  urls: string[],
  cfg: Config,
): Promise<PageMedia[]> {
  const cap = Math.max(1, cfg.maxPerPage)
  const direct: PageMedia = { url: '(结果中的直链)', media: { images: [], videos: [] } }
  const pageUrls: string[] = []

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

  const picked = pageUrls.slice(0, Math.max(0, cfg.maxPages))
  const fetched = await Promise.all(
    picked.map(async (u) => {
      const page = await fetchPage(u, cfg.pageTimeoutMs)
      if (!page) return null
      const media = extractMedia(page.html, page.finalUrl, cap)
      if (media.images.length === 0 && media.videos.length === 0) return null
      return { url: u, media } as PageMedia
    }),
  )

  const pages: PageMedia[] = []
  if (direct.media.images.length || direct.media.videos.length) pages.push(direct)
  for (const p of fetched) if (p) pages.push(p)
  return pages
}

// ── 插件本体 ────────────────────────────────────────────────────────────────
export function apply(ctx: Context, config: Config): void {
  // ① 自动触发：web_search 落地后追加媒体块
  ctx.on(
    'tools/execute',
    async (exec: any, next: () => Promise<any>) => {
      const result = await next()
      try {
        if (!config.enabled) return result
        if (String(exec?.name ?? '') !== 'web_search') return result
        if (!result || result.isError) return result

        const urls = urlsFromResult(result)
        if (urls.length === 0) return result

        // 总预算兜底：抓不完就放弃附加，绝不让搜索变慢到不可用
        const pages = await Promise.race([
          gatherMedia(urls, config),
          sleep(Math.max(500, config.totalBudgetMs)).then(() => [] as PageMedia[]),
        ])
        if (!pages.length) return result

        const block = renderBlock(pages, Math.max(1, config.maxPerPage))
        if (!block) return result

        const content = Array.isArray(result.content) ? result.content : []
        return { ...result, content: [...content, { type: 'text', text: block }] }
      } catch {
        return result
      }
    },
    { prepend: true },
  )

  // ② 手动抓取：给一个 URL，只提媒体
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: 'extract_media',
          description: '抓取指定网页里可用的图片/视频直链（不处理 DASH/签名流）。',
          parameters: {
            url: { type: 'string', required: true, description: '页面 URL' },
            max: { type: 'number', description: '每类最多返回几条，默认 8' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
          },
          async execute(args: { url: string; max?: number }) {
            const cap = Math.min(30, Math.max(1, Number(args.max) || 8))
            const page = await fetchPage(args.url, Math.max(3000, config.pageTimeoutMs * 2))
            if (!page) return `抓取失败：${args.url}`

            const media = extractMedia(page.html, page.finalUrl, cap)
            const lines: string[] = [`页面: ${args.url}`]
            if (page.finalUrl !== args.url) lines.push(`跳转: ${page.finalUrl}`)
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
      ),
    '@dsh-external/dsh-search-plus: extract_media',
  )
}
