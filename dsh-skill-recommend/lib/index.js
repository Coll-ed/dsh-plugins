/**
 * dsh-skill-recommend —— skill 推荐（模型调工具触发，之后全自动）。
 *
 * 用户定的流程（2026-11-14，勿自行改动）：
 *   1. 用户提出要用 skill
 *   2. 模型从常驻指针读到「十二、skill 推荐」，来读手册这一节，知道有这个工具
 *   3. **模型调用 `recommend_skill` 工具**
 *   4. 工具内部立刻发起一轮**独立的 low 级思考**：不吃 DSH 的提示词，用自己的 system，
 *      读插件内置的 skill 介绍表 + 当前上下文
 *   5. 那轮只回 JSON，给出推荐的 skill 名与理由
 *   6. 工具结果回到模型 → 模型继续思考（这就是"再一次 DSH 思考请求"）
 *   7. 模型按推荐用 `skill` 工具加载后干活
 *
 * 斜杠命令 `/skill-recommend` 保留为手动兜底（用户想强制跑一次时用）。
 *
 * 设计要点：
 *  · 不 import 任何 @deepseek-ai/* 包（profile 插件的 node_modules 里没有）。
 *    工具定义按 defineTool 的产出形状手搓：{ name, description, parameters, output:{schema,render}, execute }。
 *  · 不注册 web 路由 → 可热重载，不会撞 duplicate prefix route。
 *  · 防截断：输入只送 name+when；maxTokens 给足；非 stop 结束仍从文本里捞名字并如实标注。
 *  · 防重入：并发调用只有一个真跑。
 *  · 失败不阻塞：工具抛错会变成普通工具错误结果，不中止本轮。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'skill-recommend'

/**
 * 注册事件落盘 —— 否则宿主里 throw 出去没人看得见，表现就是"插件装好了但工具不存在"。
 * 诊断文件：$DSH_HOME/dsh-skill-recommend/register.log（成功与失败都记，便于核对重载是否真的生效）
 */
function recordEvent(where, detail) {
  try {
    const home = (process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
    const dir = join(home, 'dsh-skill-recommend')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'register.log'), `[${new Date().toISOString()}] ${where}: ${detail}\n`)
  } catch { /* 诊断写不进去也不影响主流程 */ }
}

/** commands=斜杠命令兜底；llm=那一次独立调用；tools=模型可调用的工具。 */
export const inject = ['commands', 'llm', 'tools']

const TOOL_NAME = 'recommend_skill'
const COMMAND = 'skill-recommend'

/** 内置介绍表（tools/gen-skills.mjs 生成）。 */
const TABLE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'skills.json')
let table
try {
  table = JSON.parse(readFileSync(TABLE_PATH, 'utf8'))
} catch {
  table = { skills: [] }
}

/** 只有模型能调用的才推荐（disabled 的只能 /name，推荐了会报错）。 */
const CANDIDATES = (table.skills ?? []).filter((s) => s && s.name && !s.disabled)

const SYSTEM_PROMPT = `你是一个技能路由器。任务：判断用户接下来这件事，是否应该先加载某个已有 skill。

规则：
1. 只从给定清单里选，不得编造名字。
2. **大多数情况不该推荐**。日常问答、闲聊、简单查询、纯粹的执行指令，一律 none。
3. 只有当某 skill 的说明与任务**直接对应**（同一类交付物 / 同一套流程）时才推荐。
4. 最多推荐 2 个，按相关度排序；第一个就是最该用的。
5. 输出必须是**单行 JSON**，不要代码块、不要解释、不要多余文字：
   {"picks":[{"name":"<清单里的名字>","why":"<20 字以内中文理由>"}]}
   或
   {"picks":[]}

拿不准就输出 {"picks":[]}。`

const MAX_CONTEXT_CHARS = 1500
const DEFAULT_MAX_TOKENS = 400
const DEFAULT_TIMEOUT_MS = 8000

/** 重入闸：并发调用只有一个真跑。 */
let busy = false

/** 从 session 里取最近几条人话，作为「当前上下文」。 */
function recentContext(agent, limit = 4) {
  let messages = []
  try { messages = agent?.session?.deriveMessages?.() ?? [] } catch { messages = [] }
  const lines = []
  for (let i = messages.length - 1; i >= 0 && lines.length < limit; i -= 1) {
    const message = messages[i]
    const role = message?.role
    if (role !== 'user' && role !== 'assistant') continue
    const text = (message.content ?? [])
      .map((block) => (typeof block === 'string' ? block : (block?.text ?? '')))
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .join('\n')
      .trim()
    if (text.length === 0) continue
    lines.unshift(`[${role}] ${text.slice(0, 600)}`)
  }
  return lines.join('\n').slice(-MAX_CONTEXT_CHARS)
}

/** 把清单压成几行：name: when。 */
function candidateLines() {
  return CANDIDATES.map((s) => `- ${s.name}: ${s.when || s.desc || '(无说明)'}`).join('\n')
}

/** 从模型输出里捞 JSON；容忍代码块、前后废话、以及被截断的尾巴。 */
function parsePicks(text) {
  if (typeof text !== 'string') return { picks: [], recovered: false }
  const start = text.indexOf('{')
  if (start < 0) return { picks: [], recovered: false }
  const candidates = [text.slice(start)]
  const close = text.lastIndexOf('}')
  if (close > start) candidates.push(text.slice(start, close + 1))
  for (const chunk of candidates) {
    try {
      const parsed = JSON.parse(chunk)
      if (Array.isArray(parsed?.picks)) return { picks: parsed.picks, recovered: false }
    } catch { /* 试下一个 */ }
  }
  const names = new Set(CANDIDATES.map((s) => s.name))
  const found = [...text.matchAll(/"name"\s*:\s*"([^"]+)"/g)]
    .map((m) => m[1])
    .filter((n) => names.has(n))
  return { picks: found.map((n) => ({ name: n, why: '' })), recovered: true }
}

/** 跑一次独立 low 轮。 */
async function runLowRound(ctx, settings, userText, outerSignal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), settings.timeoutMs)
  const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal
  let text = ''
  let finishKind = 'unknown'
  try {
    for await (const chunk of ctx.llm.stream({
      provider: settings.provider,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      maxTokens: settings.maxTokens,
      signal,
      purpose: COMMAND,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finishKind = chunk.reason?.kind ?? 'unknown'
    }
  } finally {
    clearTimeout(timer)
  }
  return { text, finishKind }
}

/**
 * 核心：给一段任务描述，返回 { picks, note, truncated }。
 * 工具与斜杠命令共用同一套，避免两条路行为漂移。
 */
async function recommend(ctx, settings, task, agent, signal) {
  if (CANDIDATES.length === 0) {
    return { picks: [], note: '内置 skill 表为空，先跑 tools/gen-skills.mjs', truncated: false }
  }
  const context = String(task ?? '').trim().length > 0 ? String(task).trim() : recentContext(agent)
  if (context.length === 0) {
    return { picks: [], note: '没有可分析的内容：给一句任务描述，或先聊两句', truncated: false }
  }

  const userText = [
    '【当前要做的事】', context, '',
    '【可用 skill 清单】', candidateLines(),
  ].join('\n')

  const { text, finishKind } = await runLowRound(ctx, settings, userText, signal)
  const { picks, recovered } = parsePicks(text)
  const byName = new Map(CANDIDATES.map((s) => [s.name, s]))
  const chosen = picks
    .map((pick) => ({ name: String(pick?.name ?? ''), why: String(pick?.why ?? '') }))
    .filter((pick) => byName.has(pick.name))
    .slice(0, 2)
    .map((pick) => ({ name: pick.name, why: pick.why || byName.get(pick.name).when || '' }))

  const truncated = finishKind === 'max-tokens' || recovered === true
  const note = chosen.length === 0
    ? `这次不建议加载 skill（模型判断不需要）${finishKind !== 'stop' ? ` · 结束原因 ${finishKind}` : ''}`
    : `建议：${chosen.map((pick) => pick.name).join(' / ')}${truncated ? ' · 输出曾被截断' : ''}`
  return { picks: chosen, note, truncated }
}

/** 工具结果里给模型看的正文。 */
function renderPicks(picks, note) {
  if (picks.length === 0) return [{ type: 'text', text: note }]
  const lines = [
    '【skill 推荐】',
    ...picks.map((pick) => `- ${pick.name}：${pick.why}`),
    '',
    '下一步：用 skill 工具按名字加载最相关的那个，然后按它的说明做。',
    '如果你判断这些建议不合适，可以忽略，直接开始。',
  ]
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 手搓 ToolDefinition（等价 defineTool 的产出形状，避免 import 宿主包）。 */
function toolDefinition(ctx, settings) {
  return {
    name: TOOL_NAME,
    description: [
      '从本机已安装的 skill 里挑出最该用的 1-2 个并说明理由。',
      '当用户说要"用 skill / 按某个流程做"，但没指明具体是哪个 skill，或任务明显需要先加载 skill 时调用它。',
      '它会在后台跑一次轻量路由（独立模型调用，不占你的上下文），返回 skill 名字；你拿到名字后再用 skill 工具加载。',
      '日常问答、闲聊、简单查询不要调用。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '一句话描述用户要做的事；省略则用当前对话的最近几条消息',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          picks: {
            type: 'array',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, why: { type: 'string' } },
              required: ['name', 'why'],
              additionalProperties: false,
            },
          },
          note: { type: 'string' },
        },
        required: ['picks', 'note'],
        additionalProperties: false,
      },
      render(_args, value) {
        return renderPicks(value?.picks ?? [], String(value?.note ?? ''))
      },
    },
    async execute(args, exec) {
      if (busy) {
        return { picks: [], note: '上一次推荐还在跑，这次先按你自己的判断做（比如直接调 skill 工具试最像的那个）' }
      }
      busy = true
      try {
        const result = await recommend(ctx, settings, args?.task, exec?.agent, exec?.signal)
        return { picks: result.picks, note: result.note }
      } catch (error) {
        return { picks: [], note: `推荐失败（不影响你继续）：${String(error?.message ?? error)}` }
      } finally {
        busy = false
      }
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = {
    enabled: config.enabled !== false,
    provider: config.provider ?? 'deepseek-official',
    model: config.model ?? 'deepseek-flash',
    reasoningEffort: config.reasoningEffort ?? 'low',
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }

  // ① 工具（主路径）：模型自己调用
  // 工具注册同样会撞名（热重载时新 fiber 先跑、旧 fiber 后销毁），所以和命令一样重试几拍。
  if (settings.enabled) {
    ctx.effect(() => {
      let disposed = false
      let disposal = null
      const register = async () => {
        let lastError = null
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (disposed) return
          try {
            disposal = ctx.tools.register(toolDefinition(ctx, settings))
            recordEvent('tools.register', '成功（第 ' + (attempt + 1) + ' 次尝试）')
            return
          } catch (error) {
            lastError = error
            if (!/duplicate|already/i.test(String(error?.message ?? error))) break
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
        }
        // 到这里说明没注册上（撞名超时或真错误），一定要留痕，不能静默
        recordEvent('tools.register', '失败（试了 20 次）：' + String(lastError?.message ?? lastError ?? 'unknown'))
      }
      void register()
      return () => {
        disposed = true
        try { disposal?.() } catch { /* 已释放 */ }
      }
    }, 'skill-recommend: tool')
  }

  // ② 斜杠命令（手动兜底）
  ctx.effect(() => {
    let disposed = false
    let disposal = null
    const register = async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (disposed) return
        try {
          disposal = ctx.commands.register({
            name: COMMAND,
            description: '手动强制跑一次 skill 推荐（模型通常自己会调 recommend_skill）',
            input: { hint: '[你想做什么；留空则读最近对话]' },
            handler: async ({ agent, rawInput, signal }) => {
              if (!settings.enabled) return { kind: 'error', text: 'skill 推荐已禁用（配置 enabled: false）' }
              if (busy) return { kind: 'error', text: '上一次推荐还在跑，稍等' }
              busy = true
              try {
                const result = await recommend(ctx, settings, rawInput, agent, signal)
                if (result.picks.length === 0) return { kind: 'success', text: result.note }
                const injected = renderPicks(result.picks, result.note)[0].text
                try {
                  agent.followup({ content: [{ type: 'text', text: injected }], source: { kind: 'user' } })
                } catch (error) {
                  return { kind: 'error', text: `推荐成功但注入失败：${String(error?.message ?? error)}` }
                }
                return { kind: 'success', text: `${result.note}（已注入下一轮）` }
              } catch (error) {
                return { kind: 'error', text: `推荐失败（不影响正常干活）：${String(error?.message ?? error)}` }
              } finally {
                busy = false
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
    void register().catch(() => { /* 命令不可用时静默 */ })
    return () => {
      disposed = true
      try { disposal?.() } catch { /* 已释放 */ }
    }
  }, 'skill-recommend: command')
}
