#!/usr/bin/env node
/**
 * 守卫自检（宿主侧，不依赖真实 harness）。
 *
 * 覆盖两层：
 *  1) normalizeMessage 纯函数：缺字段补齐 / 合法消息零改动 / 退役包装重写 / 非对象放行 / 额外字段保留
 *  2) 落库拦截：apply() 后调用 pre-step 钩子武装 → session.append('user/message', 坏消息)
 *     必须交给原 append 的是**补齐后**的消息；其他事件类型原样透传；this 绑定不变；重复武装只包一层
 *
 * 用法: node tests/verify-host.mjs     退出码 0 = 全部通过
 */

import { apply, buildStatus, normalizeMessage } from '../lib/index.js'

let passed = 0
let failed = 0
const failures = []

function check(label, condition, detail) {
  if (condition) {
    passed += 1
    process.stdout.write(`  ok   ${label}\n`)
  } else {
    failed += 1
    failures.push(label + (detail === undefined ? '' : ` — ${detail}`))
    process.stdout.write(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}\n`)
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_KIND = 'plugin:unattributed-injection'

/** 假 ctx：捕获钩子与端点注册。 */
function makeFakeCtx() {
  const hooks = []
  const endpoints = []
  const logs = []
  const ctx = {
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
    },
    on(name, handler, options) {
      hooks.push({ name, handler, options })
      return () => {}
    },
    effect(fn) {
      return fn()
    },
    webServer: {
      register(route) {
        endpoints.push(route)
        return () => {}
      },
    },
  }
  return { ctx, hooks, endpoints, logs }
}

/** 假 session：记录原 append 收到的内容。 */
function makeFakeSession() {
  const calls = []
  const session = {
    append(type, data, ...rest) {
      calls.push({ type, data, rest, thisIsSession: this === session })
      return { type, data }
    },
  }
  return { session, calls }
}

function fakeRes() {
  const captured = { status: null, body: '' }
  return {
    captured,
    writeHead(status) {
      captured.status = status
    },
    end(body) {
      captured.body = String(body)
    },
  }
}

process.stdout.write('1) normalizeMessage 纯函数\n')

{
  const bad = { content: [{ type: 'text', text: '白细胞注入' }] }
  const r = normalizeMessage(bad)
  const m = r.message
  check('缺 id → 生成 UUID', UUID_RE.test(m.id ?? ''), String(m.id))
  check('缺 source → 补默认 kind', m.source?.kind === DEFAULT_KIND, JSON.stringify(m.source))
  check('role 非 user → 纠正为 user', m.role === 'user', String(m.role))
  check('content 数组保留', Array.isArray(m.content) && m.content[0].text === '白细胞注入')
  // 该输入 content 已是数组，故只有 id/source/role 三项改动。
  check('changes 记录 3 项', r.changes.length === 3, r.changes.join(','))
  check('不改原对象（不可变）', bad.id === undefined && bad.source === undefined)
}

{
  const badContent = { id: 'i', role: 'user', source: { kind: 'user' }, content: 'not-an-array' }
  const r = normalizeMessage(badContent)
  check('content 非数组 → 置空数组', Array.isArray(r.message.content) && r.message.content.length === 0)
  check('content 用例 changes 仅 content', r.changes.length === 1 && r.changes[0] === 'content', r.changes.join(','))
}

{
  const good = { id: 'x', role: 'user', source: { kind: 'user' }, content: [], form: 'keep' }
  const r = normalizeMessage(good)
  check('合法消息零改动', r.changes.length === 0)
  check('合法消息返回原引用', r.message === good)
}

{
  const wrapped = { source: { kind: 'plugin', plugin: '@dsh-external/dsh-harness-wbc', form: 'x' }, role: 'user', content: [] }
  const r = normalizeMessage(wrapped)
  check('退役包装 → plugin:<名字>', r.message.source.kind === 'plugin:@dsh-external/dsh-harness-wbc', JSON.stringify(r.message.source))
  check('退役包装丢弃 plugin 字段', r.message.source.plugin === undefined)
  check('退役包装保留其它字段', r.message.source.form === 'x')
}

{
  const noPluginName = { source: { kind: 'plugin' }, role: 'user', content: [] }
  const r = normalizeMessage(noPluginName)
  check('包装缺 plugin 名 → 用默认 kind', r.message.source.kind === DEFAULT_KIND, JSON.stringify(r.message.source))
}

{
  const r = normalizeMessage('not-an-object')
  check('非对象不抛异常且原样返回', r.message === 'not-an-object' && r.changes.length === 0)
}

process.stdout.write('\n2) 落库拦截（session.append 包装）\n')

{
  const { ctx, hooks, endpoints, logs } = makeFakeCtx()
  apply(ctx, {})

  const preStep = hooks.find((h) => h.name === 'agent/pre-step')
  check('注册了 agent/pre-step 钩子', preStep !== undefined)
  check('钩子使用 prepend（尽早武装）', preStep?.options?.prepend === true)
  check('注册了只读状态端点', endpoints.some((e) => e.path === '/dsh-injection-guard/status'))

  const { session, calls } = makeFakeSession()
  const decision = { kind: 'enter', messages: [] }
  const runHook = () => preStep.handler({ agent: { session } }, async () => decision)

  await runHook()
  await runHook() // 重复武装：应只包一层

  session.append('user/message', { content: [{ type: 'text', text: '注入' }] }, { surfaceOp: 'append' })
  const first = calls.at(-1)
  check('落库消息被补齐 id', UUID_RE.test(first.data.id ?? ''), String(first.data.id))
  check('落库消息被补齐 source', first.data.source?.kind === DEFAULT_KIND)
  check('落库消息 role=user', first.data.role === 'user')
  check('surfaceOp 原样透传', first.rest[0]?.surfaceOp === 'append')
  check('this 绑定到 session', first.thisIsSession === true)

  const untouched = { type: 'text', text: 'x' }
  session.append('tool/result', untouched)
  check('其他事件类型原样透传（同引用）', calls.at(-1).data === untouched)

  const valid = { id: 'v', role: 'user', source: { kind: 'user' }, content: [] }
  session.append('user/message', valid)
  check('已合法消息不改写（同引用）', calls.at(-1).data === valid)

  const notObject = 'raw-string'
  session.append('user/message', notObject)
  check('非对象消息原样放行不抛错', calls.at(-1).data === notObject)
  check('非对象消息有显式告警', logs.some(([level, m]) => level === 'warn' && m.includes('不是对象')))

  // 端点自检：回环可读、非回环拒绝，且 armed 只计一次（重复武装不重复计数）
  const route = endpoints.find((e) => e.path === '/dsh-injection-guard/status')
  const res = fakeRes()
  route.handler({ socket: { remoteAddress: '127.0.0.1' } }, res)
  const status = JSON.parse(res.captured.body)
  check('端点回环 200', res.captured.status === 200)
  check('端点报告 armed=1', status.armed === 1, JSON.stringify(status))
  check('端点报告 normalized>=1', status.normalized >= 1, JSON.stringify(status))
  const forbidden = fakeRes()
  route.handler({ socket: { remoteAddress: '10.0.0.5' } }, forbidden)
  check('端点非回环 403', forbidden.captured.status === 403)
}

{
  // disabled 时不应注册任何钩子
  const { ctx, hooks, endpoints } = makeFakeCtx()
  apply(ctx, { enabled: false })
  check('enabled:false 不注册钩子', hooks.length === 0 && endpoints.length === 0)
}

{
  // buildStatus 形状（供外部观测脚本依赖）
  const status = buildStatus({ armed: 2, normalized: 3, byField: { id: 1, source: 2 }, lastAt: 'now', lastText: 't' })
  check('buildStatus 形状稳定', status.armed === 2 && status.normalized === 3 && status.byField.source === 2 && status.lastAt === 'now')
}

process.stdout.write(`\n通过 ${passed} / 失败 ${failed}\n`)
if (failed > 0) {
  for (const line of failures) process.stdout.write(`  - ${line}\n`)
  process.exit(1)
}
process.exit(0)
