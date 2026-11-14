/**
 * @dsh-external/dsh-tool-timeout-guard
 *
 * 给所有工具调用强制加一层「到点就返回」的超时。
 *
 * 为什么需要它：官方的 @deepseek-ai/dsh-tool-call-timeout-policy 是合作式的——
 * 只有当工具自己声明了 timeoutMs 才会生效，而且它执行的是 `await next()`，
 * 也就是「一直等工具返回，超时后再把结果换成一句 timed out」。所以工具卡住时
 * 对话跟着一起卡死，中止也停不下来。
 *
 * 这里改成 Promise.race：到点立刻把超时错误交给模型，不再等工具自己放弃。
 * 代价是工具本体可能仍在后台跑（无法通用地杀），但对话能继续，不再被拖住。
 */
import type { Context } from 'cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from 'schemastery'

export const name = '@dsh-external/dsh-tool-timeout-guard'
export const inject = ['tools']

export interface Config {
  enabled: boolean
  defaultTimeoutMs: number
  longTools: string
}

export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关'),
  defaultTimeoutMs: z.number().default(120000).description('未单独配置的工具默认超时（毫秒）'),
  longTools: z.string().default('').description('按工具名覆盖超时，格式 name=毫秒,name=毫秒'),
})

const TIMED_OUT = Symbol('timed-out')
const ABORTED = Symbol('aborted')

interface TimeoutRecord {
  name: string
  budgetMs: number
  kind: 'timeout' | 'abort'
  at: string
}

const RECENT_LIMIT = 20

function parseOverrides(raw: string): Map<string, number> {
  const overrides = new Map<string, number>()
  for (const pair of String(raw ?? '').split(',')) {
    const [key, value] = pair.split('=').map((part) => part.trim())
    if (!key) continue
    const ms = Number(value)
    if (Number.isFinite(ms) && ms > 0) overrides.set(key, ms)
  }
  return overrides
}

function timeoutResult(name: string, budgetMs: number) {
  const message = `工具 "${name}" 超过 ${budgetMs}ms 没有返回，已放弃等待（工具本体可能仍在后台运行）`
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: {
      message,
      info: { name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT_GUARD' },
    },
  }
}

function abortResult(name: string) {
  const message = `工具 "${name}" 已中止（收到 abort 信号）`
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: {
      message,
      info: { name: 'ToolAbortedError', code: 'TOOL_ABORTED' },
    },
  }
}

export function apply(ctx: Context, config: Config): void {
  const enabled = config?.enabled !== false
  if (!enabled) return

  const defaultMs = Math.max(1000, Number(config?.defaultTimeoutMs) || 120_000)
  const overrides = parseOverrides(config?.longTools ?? '')
  const recent: TimeoutRecord[] = []

  const budgetFor = (toolName: string): number => overrides.get(toolName) ?? defaultMs

  const remember = (record: TimeoutRecord) => {
    recent.unshift(record)
    if (recent.length > RECENT_LIMIT) recent.length = RECENT_LIMIT
  }

  // 挂在 tools/execute 上，prepend 保证先于官方 timeout-policy 执行
  ctx.on('tools/execute', async (exec: any, next: () => Promise<any>) => {
    const toolName = String(exec?.name ?? '(unknown)')
    const budgetMs = budgetFor(toolName)

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const pending = next()
    // race 输掉的那一侧可能稍后 reject，吞掉以免 unhandledRejection
    pending.catch(() => {})

    const timeoutSide = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), budgetMs)
      // 不阻止进程退出
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref()
      }
    })

    const signal = exec?.signal
    const abortSide = new Promise<typeof ABORTED>((resolve) => {
      if (!signal || typeof signal.addEventListener !== 'function') return
      if (signal.aborted) {
        resolve(ABORTED)
        return
      }
      onAbort = () => resolve(ABORTED)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    try {
      const winner = await Promise.race([pending, timeoutSide, abortSide])
      if (winner === TIMED_OUT) {
        remember({ name: toolName, budgetMs, kind: 'timeout', at: new Date().toISOString() })
        return timeoutResult(toolName, budgetMs)
      }
      if (winner === ABORTED) {
        remember({ name: toolName, budgetMs, kind: 'abort', at: new Date().toISOString() })
        return abortResult(toolName)
      }
      return winner
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }
  }, { prepend: true })

  // 让「刚才到底哪个工具卡了」可查，不用翻日志
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'tool_timeout_status',
    description: '查看工具超时守卫的当前配置与最近超时/中止记录。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      const lines = [
        `enabled        : ${String(enabled)}`,
        `defaultTimeout : ${String(defaultMs)}ms`,
        `overrides      : ${overrides.size === 0 ? '(none)' : [...overrides].map(([k, v]) => `${k}=${v}ms`).join(', ')}`,
        `recent         : ${recent.length === 0 ? '(没有超时记录)' : ''}`,
      ]
      for (const item of recent) {
        lines.push(`  - ${item.at}  ${item.kind.toUpperCase()}  ${item.name}  budget=${item.budgetMs}ms`)
      }
      return lines.join('\n')
    },
  })), '@dsh-external/dsh-tool-timeout-guard: status tool')
}
