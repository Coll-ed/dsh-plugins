/**
 * dsh-gate —— 把工作纪律从「提示词建议」变成「执行前闸门」
 *
 * 为什么要有它：dsh-careful 那套规则写在 systemPrompt 里，本质是建议——模型在压力下
 * （上下文长、任务急、连着改几处）会跳过它，而且跳过了没有任何痕迹，用户只能靠"感觉"。
 * 闸门不一样：它在 tools 的执行链上，拦下来时模型收到的是 `Error: …`，绕不过去，
 * 并且每次拦截都落盘，能统计违规率。
 *
 * 机制（官方契约，见 dsh-tools/lib/pipeline.js）：
 *   · ctx.tools.guard(fn)：fn(exec) 返回 undefined = 放行；返回字符串或 {reason} = 拒绝，
 *     模型侧收到 isError 的 `Error: <reason>`。守卫在 pre-execute 策略与审批之后执行。
 *   · ctx.on('tools/post-execute', (exec, result, next) => …)：执行完的记录点，
 *     用来记住"这个会话读过哪些文件 / 验证过哪些路径"。
 *
 * 判定逻辑都在 ./rules.js（纯函数，可单测）。
 */

import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  SHELL_TOOLS,
  WRITE_TOOLS,
  checkDestructive,
  checkHereString,
  checkReadBeforeWrite,
  createState,
  normPath,
  recordVerifiedFromCommand,
} from './rules.js'

export const name = 'dsh-gate'

/** 只要 tools 服务。 */
export const inject = ['tools']

const MAX_SESSIONS = 32

const DEFAULTS = Object.freeze({
  enabled: true,
  readBeforeWrite: true,
  destructiveGuard: true,
  hereStringGuard: true,
  log: true,
})

function mergeConfig(config) {
  const cfg = { ...DEFAULTS }
  if (config && typeof config === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (config[key] !== undefined) cfg[key] = Boolean(config[key])
    }
  }
  return cfg
}

function dshHome() {
  const home = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  return home
}

function makeLogger(enabled) {
  const dir = join(dshHome(), 'dsh-gate')
  let file = ''
  try {
    mkdirSync(dir, { recursive: true })
    file = join(dir, 'gate.log')
  } catch {
    file = ''
  }
  return (line) => {
    if (!enabled || !file) return
    try {
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
    } catch {
      /* 日志写不进去不影响拦人 */
    }
  }
}

/** 从 exec 里取会话键：优先 session.id，退化到 agent.id。 */
function sessionKey(exec) {
  const agent = exec?.agent
  const id = agent?.session?.id || agent?.id || ''
  return String(id || '(unknown)')
}

/** 取工具实参（官方给的是 exec.arguments，deep-frozen）。 */
function argsOf(exec) {
  const a = exec?.arguments
  return a && typeof a === 'object' ? a : {}
}

export function apply(ctx, config = null) {
  const cfg = mergeConfig(config)
  if (!cfg.enabled) return

  const log = makeLogger(cfg.log)
  /** @type {Map<string, { read: Set<string>, wrote: Set<string>, verified: Set<string>, t: number }>} */
  const sessions = new Map()

  function stateFor(key) {
    let s = sessions.get(key)
    if (!s) {
      s = { ...createState(), t: Date.now() }
      sessions.set(key, s)
      while (sessions.size > MAX_SESSIONS) {
        // 最久没动过的会话先淘汰
        let oldestKey = ''
        let oldest = Infinity
        for (const [k, v] of sessions) {
          if (v.t < oldest) {
            oldest = v.t
            oldestKey = k
          }
        }
        if (!oldestKey) break
        sessions.delete(oldestKey)
      }
    }
    s.t = Date.now()
    return s
  }

  // ── 记录点：执行成功后记下"读过什么 / 写过什么 / 验证过什么" ──────────────
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      const toolName = String(exec?.name || '')
      const accepted = decision?.kind === 'accept' || decision?.kind === 'block'
      if (!accepted) return decision
      if (decision?.kind === 'block') return decision // 执行失败/被拦的不算读过
      const args = argsOf(exec)
      const state = stateFor(sessionKey(exec))

      if (toolName === 'read') {
        const key = normPath(args.file_path ?? args.path)
        if (key) state.read.add(key)
      } else if (WRITE_TOOLS.has(toolName)) {
        const key = normPath(args.file_path ?? args.path)
        if (key) {
          state.wrote.add(key)
          state.read.add(key) // 自己写的，内容已知
        }
      } else if (SHELL_TOOLS.has(toolName)) {
        recordVerifiedFromCommand(state, args.command ?? args.cmd)
      }
    } catch {
      /* 记账失败绝不影响工具结果 */
    }
    return decision
  })

  // ── 闸门：pre-execute 之后、真正执行之前 ────────────────────────────────
  ctx.effect(
    () =>
      ctx.tools.guard((exec) => {
        try {
          const toolName = String(exec?.name || '')
          const args = argsOf(exec)
          const state = stateFor(sessionKey(exec))

          if (cfg.hereStringGuard && SHELL_TOOLS.has(toolName)) {
            const verdict = checkHereString({ command: args.command ?? args.cmd })
            if (!verdict.ok) {
              log(`deny here-string tool=${toolName} ${JSON.stringify(String(args.command ?? args.cmd).slice(0, 160))}`)
              return verdict.reason
            }
          }

          if (cfg.destructiveGuard && SHELL_TOOLS.has(toolName)) {
            const verdict = checkDestructive({
              command: args.command ?? args.cmd,
              verified: state.verified,
            })
            if (!verdict.ok) {
              log(`deny destructive tool=${toolName} ${JSON.stringify(String(args.command ?? args.cmd).slice(0, 160))}`)
              return verdict.reason
            }
          }

          if (cfg.readBeforeWrite && WRITE_TOOLS.has(toolName)) {
            const filePath = args.file_path ?? args.path
            let exists = false
            let size = 0
            if (typeof filePath === 'string' && filePath.trim() !== '') {
              try {
                const st = statSync(filePath)
                exists = st.isFile()
                size = st.size
              } catch {
                exists = false
              }
            }
            const verdict = checkReadBeforeWrite({
              toolName,
              filePath,
              state,
              exists,
              size,
            })
            if (!verdict.ok) {
              log(`deny read-before-write tool=${toolName} ${JSON.stringify(String(filePath).slice(0, 160))}`)
              return verdict.reason
            }
          }
        } catch {
          /* 闸门自己出错就放行——宁可漏拦，不可误伤整轮 */
        }
        return undefined
      }),
    'dsh-gate: pre-execute guard',
  )
}
