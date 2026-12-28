/**
 * 离线自检 dsh-skill-recommend。
 *
 * 桩 ctx（tools / commands / llm）+ 桩 agent（session / followup），真跑工具与命令，断言：
 *   A. 工具路径（主路径）
 *     1. 注册了 recommend_skill，参数 schema 只有一个可选 task
 *     2. execute 返回 { picks, note }，且 note 含名字
 *     3. render 产出的正文含 skill 名与「下一步：用 skill 工具」
 *     4. 那轮调用带独立 system、reasoningEffort=low、只有一条 user 消息
 *     5. 清单外的名字被过滤 → picks 为空
 *     6. 输出被截断（max-tokens）仍捞回名字，note 里标注
 *     7. 上游抛错 → 返回 note 而不是抛（不中止本轮）
 *     8. 并发调用只跑一次（重入闸）
 *   B. 命令路径（手动兜底）
 *     9. 命令注册成功；有推荐时 followup 一次，注入文本为 user 角色
 *    10. 无推荐时不 followup
 *   C. enabled:false 时不注册工具、命令直接拒绝
 *
 * 用法：node tests/verify.mjs
 */
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const results = []
const check = (label, pass, detail) => results.push({ label, pass, detail })

function makeLlm(scripts) {
  const calls = []
  let index = 0
  return {
    calls,
    stream(options) {
      calls.push(options)
      const script = scripts[Math.min(index, scripts.length - 1)]
      index += 1
      return (async function* () {
        if (script.throw) throw new Error(script.throw)
        for (const piece of script.chunks ?? []) yield { type: 'text-delta', index: 0, text: piece }
        yield { type: 'finish', reason: { kind: script.finish ?? 'stop' } }
      })()
    },
  }
}

function makeAgent() {
  const followups = []
  return {
    followups,
    session: {
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: '帮我把这篇讲稿做成能讲的 PPT' }] },
        { role: 'assistant', content: [{ type: 'text', text: '好的，先说下页数和风格。' }] },
      ],
    },
    followup(message) { followups.push(message) },
  }
}

async function mount(scripts, config = {}) {
  const mod = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)
  const llm = makeLlm(scripts)
  const state = { tool: null, command: null }
  const ctx = {
    effect: (fn) => fn(),
    tools: {
      register: (definition) => {
        state.tool = definition
        return () => { state.tool = null }
      },
    },
    commands: {
      register: (definition) => {
        if (state.command !== null) throw new Error('duplicate command name "skill-recommend"')
        state.command = definition
        return () => { state.command = null }
      },
    },
    llm,
  }
  mod.apply(ctx, config)
  await new Promise((resolve) => setTimeout(resolve, 20))
  return { ...state, llm, ctx }
}

// ── A. 工具路径 ─────────────────────────────────────────────
{
  const { tool, llm } = await mount([
    { chunks: ['{"picks":[{"name":"guizang-ppt-skill","why":"要做可讲的网页 PPT"}]}'] },
  ])
  check('工具已注册且名为 recommend_skill', tool?.name === 'recommend_skill', tool?.name)
  const props = Object.keys(tool?.parameters?.properties ?? {})
  check('参数只有可选 task', props.length === 1 && props[0] === 'task' && (tool?.parameters?.required ?? []).length === 0,
    JSON.stringify(props))
  check('工具声明了 output.schema 与 render', Boolean(tool?.output?.schema) && typeof tool?.output?.render === 'function')

  const agent = makeAgent()
  const value = await tool.execute({ task: '做一份发布会用的网页 PPT' }, { agent, signal: undefined })
  check('execute 返回 picks', Array.isArray(value?.picks) && value.picks[0]?.name === 'guizang-ppt-skill',
    JSON.stringify(value?.picks))
  check('note 里带名字', String(value?.note).includes('guizang-ppt-skill'), value?.note)

  const blocks = tool.output.render({}, value)
  const rendered = blocks?.[0]?.text ?? ''
  check('render 含下一步指引', rendered.includes('skill 工具') && rendered.includes('guizang-ppt-skill'))

  const call = llm.calls[0]
  check('那轮带独立 system', typeof call?.system === 'string' && call.system.includes('技能路由器'))
  check('reasoningEffort=low', call?.reasoningEffort === 'low', String(call?.reasoningEffort))
  check('messages 只有一条 user', call?.messages?.length === 1 && call.messages[0].role === 'user')
  check('provider/model 有默认值', call?.provider === 'deepseek-official' && call?.model === 'deepseek-flash',
    `${call?.provider}/${call?.model}`)
}

// 清单外名字被过滤
{
  const { tool } = await mount([{ chunks: ['{"picks":[{"name":"not-a-real-skill","why":"编的"}]}'] }])
  const value = await tool.execute({ task: '随便' }, { agent: makeAgent() })
  check('清单外的名字被过滤', value.picks.length === 0 && String(value.note).includes('不建议'), value?.note)
}

// 截断兜底
{
  const { tool } = await mount([
    { chunks: ['{"picks":[{"name":"humanizer-zh","why":"润色'], finish: 'max-tokens' },
  ])
  const value = await tool.execute({ task: '这段文案太 AI 了' }, { agent: makeAgent() })
  check('截断仍捞回名字', value.picks[0]?.name === 'humanizer-zh', JSON.stringify(value.picks))
  check('截断在 note 里标注', String(value.note).includes('截断'), value?.note)
}

// 上游抛错不抛出
{
  const { tool } = await mount([{ throw: 'provider exploded' }])
  const value = await tool.execute({ task: '试试' }, { agent: makeAgent() })
  check('上游异常 → 返回 note 而非抛出', value.picks.length === 0 && String(value.note).includes('不影响'), value?.note)
}

// 重入闸
{
  const { tool } = await mount([{ chunks: ['{"picks":[]}'] }])
  const agent = makeAgent()
  const first = tool.execute({ task: '第一次' }, { agent })
  const second = await tool.execute({ task: '第二次' }, { agent })
  await first
  check('并发第二个被挡', String(second.note).includes('还在跑'), second?.note)
}

// 无 task 时读最近对话
{
  const { tool, llm } = await mount([{ chunks: ['{"picks":[]}'] }])
  await tool.execute({}, { agent: makeAgent() })
  const userText = String(llm.calls[0]?.messages?.[0]?.content?.[0]?.text ?? '')
  check('省略 task 时用最近对话', userText.includes('讲稿'), userText.slice(0, 40))
}

// ── B. 命令路径（兜底）─────────────────────────────────────
{
  const { command } = await mount([{ chunks: ['{"picks":[{"name":"guizang-ppt-skill","why":"做 PPT"}]}'] }])
  check('命令已注册', typeof command?.handler === 'function')
  const agent = makeAgent()
  const result = await command.handler({ agent, rawInput: '做 PPT' })
  check('命令返回 success', result?.kind === 'success', result?.text)
  check('命令路径 followup 一次', agent.followups.length === 1)
  const injected = agent.followups[0]?.content?.[0]?.text ?? ''
  check('注入文本含 skill 名', injected.includes('guizang-ppt-skill'))
  check('注入 source 为 user', agent.followups[0]?.source?.kind === 'user')
}

{
  const { command } = await mount([{ chunks: ['{"picks":[]}'] }])
  const agent = makeAgent()
  const result = await command.handler({ agent, rawInput: '今天几号' })
  check('无推荐时不 followup', agent.followups.length === 0 && result?.kind === 'success', result?.text)
}

// ── C. enabled:false ──────────────────────────────────────
{
  const { tool, command } = await mount([{ chunks: ['{"picks":[]}'] }], { enabled: false })
  check('enabled:false 时不注册工具', tool === null)
  const result = await command.handler({ agent: makeAgent(), rawInput: 'x' })
  check('enabled:false 命令直接拒绝', result?.kind === 'error' && result.text.includes('禁用'), result?.text)
}

console.log('--- 自检结果 ---')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)
const tableJson = JSON.parse(readFileSync(join(here, '..', 'lib', 'skills.json'), 'utf8'))
console.log(`内置表：${tableJson.count} 个 skill，其中 disabled ${tableJson.skills.filter((s) => s.disabled).length} 个（不参与推荐）`)
process.exit(failed === 0 ? 0 : 1)
