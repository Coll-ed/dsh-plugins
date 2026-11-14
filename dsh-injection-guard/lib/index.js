/**
 * @dsh-external/dsh-injection-guard —— 会话日志「注入守卫」（兜底）
 *
 * ## 要解决的故障（2026-10-04 实测事故）
 *
 * 插件在 `agent/pre-step` 里往 `decision.messages` 追加的消息，会被 agent loop 逐条
 * 落库成 durable 事件（官方 dsh-agent-loop/lib/index.js:1061）：
 *
 *   if (firstAttempt) for (const message of decision.messages)
 *     this.session.append("user/message", message, { surfaceOp: "append" });
 *
 * 若注入消息缺字段，`append` 本身**不会报错**（它只校验事件信封），但该会话从此
 * 无法 resume/打开 —— 官方读盘校验分两层都会拒：
 *   - 格式层 message-sources.js：`format v4 message requires a producer-owned source kind`
 *     （要求 source 是对象、kind 非空且 !== 'plugin'）
 *   - 会话层 dsh-session assertMessageEventShape：`session event at seq N lacks an identified message`
 *     （要求 message.id 非空、role 与事件类型匹配、content 是数组）
 *
 * ## 做法（为什么不用 agent/pre-step 的水位排序）
 *
 * `{ prepend: true }` 的语义是「最后注册者最外层」，所以靠 pre-step 排序去堵是不可靠的：
 * 谁后加载谁在外层，先注册的守卫看不见后加载插件追加的消息。
 * 本插件改为**包住该 agent 的 `session.append`**，在真正落库的那一刻拦截
 * `type === 'user/message'`，补齐字段后再调用原方法 —— **与注册顺序完全无关**。
 *
 * 只补字段，不改内容、不丢内容、不删事件（v4 要求 seq 稠密，删事件同样会 corrupt）。
 * 全程 fail-open：任何异常都原样放行并记日志，绝不阻断 agent loop。
 *
 * 配置（cordis config / profile patch 均可）：
 *   { enabled: true, defaultSourceKind: 'plugin:unattributed-injection', endpointEnabled: true }
 */

import { randomUUID } from 'node:crypto'

export const name = '@dsh-external/dsh-injection-guard'

/** 官方读盘校验要求的注入口径：source 必须是对象、kind 非空且不等于退役包装值。 */
const RETIRED_PLUGIN_KIND = 'plugin'
/** 官方 producerKind() 对第三方生产者的兜底写法：`plugin:<包名>`。 */
const THIRD_PARTY_KIND_PREFIX = 'plugin:'
/** user/message 事件的 message.role 必须为该值（官方 MESSAGE_ROLE_BY_TYPE）。 */
const REQUIRED_ROLE = 'user'
/** 观测端点的路径前缀（浏览器端按同值拼接，跨端契约）。 */
const ROUTE_PREFIX = '/dsh-injection-guard'
/** 端点仅服务回环地址。 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
/** 日志里附带注入正文的截断长度（够识别来源，又不刷屏）。 */
const LOG_TEXT_CHARS = 60

const DEFAULTS = {
  enabled: true,
  /** 无法判断生产者时使用的 source.kind。语义：由守卫标记的未署名注入。 */
  defaultSourceKind: `${THIRD_PARTY_KIND_PREFIX}unattributed-injection`,
  /** 是否注册只读观测端点（关掉也能正常工作）。 */
  endpointEnabled: true,
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 取消息正文的前若干字符，仅用于日志定位来源。 */
export function describeMessage(message) {
  const content = isObject(message) ? message.content : undefined
  const text = Array.isArray(content)
    ? content
        .map((block) => (isObject(block) && typeof block.text === 'string' ? block.text : ''))
        .join('')
    : ''
  return text.replace(/\s+/g, ' ').slice(0, LOG_TEXT_CHARS)
}

/**
 * 补齐一条 message 的官方必需字段。纯函数、无副作用、不抛异常。
 *
 * @param {unknown} message 待落库的 user/message 的 data
 * @param {{ defaultSourceKind?: string }} [options]
 * @returns {{ message: unknown, changes: string[] }}
 *   changes 为改动的字段名列表；为空表示无需改动（此时 message 为原引用）。
 */
export function normalizeMessage(message, options = {}) {
  const defaultSourceKind = typeof options.defaultSourceKind === 'string' && options.defaultSourceKind.length > 0
    ? options.defaultSourceKind
    : DEFAULTS.defaultSourceKind
  if (!isObject(message)) {
    // 非对象无法安全补字段（官方会以 "requires message objects" 拒绝）；交由调用方决定并记日志。
    return { message, changes: [] }
  }

  const changes = []
  let next = message

  if (typeof message.id !== 'string' || message.id.length === 0) {
    next = { ...next, id: randomUUID() }
    changes.push('id')
  }

  const source = next.source
  if (!isObject(source) || typeof source.kind !== 'string' || source.kind.length === 0) {
    next = { ...next, source: { kind: defaultSourceKind } }
    changes.push('source')
  } else if (source.kind === RETIRED_PLUGIN_KIND) {
    // 官方 v3→v4 迁移的等价变换：丢掉 plugin 字段，kind 变成生产者自己的 kind。
    const plugin = typeof source.plugin === 'string' && source.plugin.length > 0 ? source.plugin : undefined
    const rewritten = { ...source, kind: plugin === undefined ? defaultSourceKind : `${THIRD_PARTY_KIND_PREFIX}${plugin}` }
    delete rewritten.plugin
    next = { ...next, source: rewritten }
    changes.push('source:retired-plugin')
  }

  if (next.role !== REQUIRED_ROLE) {
    next = { ...next, role: REQUIRED_ROLE }
    changes.push('role')
  }

  if (!Array.isArray(next.content)) {
    next = { ...next, content: [] }
    changes.push('content')
  }

  return { message: next, changes }
}

/** 包装一个 session 的 append；每个 session 只包装一次。 */
function armSession(session, config, log, stats) {
  if (session === undefined || session === null || stats.armedSessions.has(session)) return false
  if (typeof session.append !== 'function') {
    log('warn', 'session.append 不可用，无法武装（该会话不做兜底）')
    return false
  }
  const originalAppend = session.append
  stats.armedSessions.add(session)

  session.append = function guardedAppend(type, data, ...rest) {
    if (type === 'user/message') {
      try {
        const { message, changes } = normalizeMessage(data, { defaultSourceKind: config.defaultSourceKind })
        if (changes.length > 0) {
          for (const field of changes) stats.byField[field] = (stats.byField[field] ?? 0) + 1
          stats.normalized += 1
          stats.lastAt = new Date().toISOString()
          stats.lastText = describeMessage(data)
          log('warn', `归一化注入消息（${changes.join('+')}）：${stats.lastText}`)
          return originalAppend.call(this, type, message, ...rest)
        }
        if (!isObject(data)) log('warn', '注入消息不是对象，无法补字段（原样落库）')
      } catch (error) {
        // fail-open：守卫绝不能让 agent loop 失败。
        log('warn', '归一化失败，原样落库：' + String(error && error.message ? error.message : error))
      }
    }
    return originalAppend.call(this, type, data, ...rest)
  }
  stats.armed += 1
  log('info', `已武装会话日志守卫（累计 ${stats.armed} 个会话）`)
  return true
}

/** 组装只读状态（供端点与自检使用）。 */
export function buildStatus(stats) {
  return {
    ok: true,
    armed: stats.armed,
    normalized: stats.normalized,
    byField: { ...stats.byField },
    lastAt: stats.lastAt ?? null,
    lastText: stats.lastText ?? null,
  }
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  if (config.enabled === false) return

  const log = (level, message) => {
    try {
      const logger = ctx.logger
      if (logger && typeof logger[level] === 'function') logger[level]('[dsh-injection-guard] ' + message)
    } catch {
      // 日志本身失败不影响守卫。
    }
  }

  const stats = { armed: 0, normalized: 0, byField: {}, lastAt: null, lastText: null, armedSessions: new WeakSet() }

  // 落库前一刻的拦截：pre-step 期间武装（同一步的 append 发生在本 waterfall 之后）。
  ctx.on('agent/pre-step', async (arg, next) => {
    try {
      armSession(arg?.agent?.session, config, log, stats)
    } catch (error) {
      log('warn', '武装失败，跳过本步：' + String(error && error.message ? error.message : error))
    }
    return next()
  }, { prepend: true })

  if (config.endpointEnabled === false) return
  try {
    const isLoopback = (req) => typeof req.socket?.remoteAddress === 'string' && LOOPBACK.has(req.socket.remoteAddress)
    ctx.effect(() => ctx.webServer.register({
      path: `${ROUTE_PREFIX}/status`,
      handler: (req, res) => {
        const body = Buffer.from(JSON.stringify(isLoopback(req) ? buildStatus(stats) : { ok: false, error: 'loopback only' }), 'utf8')
        res.writeHead(isLoopback(req) ? 200 : 403, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length) })
        res.end(body)
      },
    }))
  } catch (error) {
    // 端点只是观测手段，注册失败不影响守卫本体。
    log('warn', '观测端点注册失败（守卫仍生效）：' + String(error && error.message ? error.message : error))
  }
}
