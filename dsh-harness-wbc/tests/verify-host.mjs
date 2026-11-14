/**
 * 离线自检 dsh-harness-wbc 的宿主侧。
 *
 * 做法：桩一个最小 cordis ctx（webServer.register / setInterval / effect / on /
 * systemPrompt / logger），真跑 apply()，然后把注册的路由**当函数调用**，
 * 并手动触发 agent/pre-step 钩子，验证完整链路：
 *   ① 会话扫描（从隔离的临时 DSH_HOME 读会话目录）
 *   ② 会话自报身份（whoami）→ 名录 /directory
 *   ③ 跨会话投递 → pre-step 注入（用实测确认的 arg.agent.id）→ pending→delivered
 *   ④ 授权握手：非目标会话不得裁决，目标会话可裁决
 *   ⑤ 边界：回环守卫、未知 op、info 类不可裁决
 *
 * 全程只写临时目录（测试自己创建并清理），不触碰真实 DSH_HOME。
 *
 * 用法：node tests/verify-host.mjs
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')

/** 常量集中（含本机实测得到的钩子字段路径）。 */
const CONST = {
  /** 端点前缀，与插件 CONSTANTS.routePrefix 同值。 */
  routePrefix: '/dsh-harness-wbc',
  /** 官方 pre-step 入参里承载会话身份的字段路径（2026-10-04 经 dsh-hook-probe 实测）。 */
  agentIdPath: 'agent.id',
  /** 桩 cwd：不含盘符，避免测试依赖本机路径。 */
  stubCwd: 'sandbox/workdir',
}

const results = []
const check = (label, pass, detail) => { results.push({ label, pass, detail: detail ?? '' }) }

// ── 隔离的临时 DSH_HOME + 两个假会话 ────────────────────────────────────────
const sandbox = join(tmpdir(), `wbc-verify-${process.pid}-${Date.now()}`)
const sessionsRoot = join(sandbox, 'sessions', '--F-A-K-E--')
mkdirSync(sessionsRoot, { recursive: true })

/** 写一个最小会话日志：单帧 zstd，首行是 header。 */
function writeSession(dirName, header) {
  const dir = join(sessionsRoot, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8')))
}

const ROOT_A = 'session-aaaa1111-0000-0000-0000-000000000001'
const ROOT_B = 'session-bbbb2222-0000-0000-0000-000000000002'
/** 第三个会话：**刻意始终不自报**，用于验证「未自报」路径与名录计数。 */
const ROOT_C = 'session-cccc3333-0000-0000-0000-000000000003'
writeSession(ROOT_A, { type: 'session', version: 4, id: ROOT_A, cwd: CONST.stubCwd, delegationDepth: 0 })
writeSession(ROOT_B, { type: 'session', version: 4, id: ROOT_B, cwd: CONST.stubCwd, delegationDepth: 0 })
writeSession(ROOT_C, { type: 'session', version: 4, id: ROOT_C, cwd: CONST.stubCwd, delegationDepth: 0 })

process.env.DSH_HOME = sandbox

// ── 桩 cordis ctx ──────────────────────────────────────────────────────────
const routes = new Map()
const hooks = new Map()
const promptSections = []
let intervalCalls = 0

/**
 * agents 服务桩：记录唤醒调用。
 * `resume` 默认成功；`failNext` 用于测失败分支。
 * 唤醒是 fire-and-forget（不阻塞投递），所以断言前要 await 这些 promise。
 */
const wakeCalls = []
const followupCalls = []
const pendingWakes = []
/** 已挂载的 live agent 桩：本次只登记 session-wake-probe-0001（模拟宿主持有句柄的会话）。 */
const liveAgents = new Map()
const agentsStub = {
  failNext: null,
  get(sessionId) {
    return liveAgents.get(sessionId)
  },
  resume(options) {
    wakeCalls.push(options)
    if (agentsStub.failNext !== null) {
      const message = agentsStub.failNext
      agentsStub.failNext = null
      return Promise.reject(new Error(message))
    }
    return Promise.resolve({ agent: { id: options.resumeSessionId } })
  },
}
/** 等所有 fire-and-forget 的唤醒落地。 */
async function settleWakes() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const ctx = {
  logger: { info() {}, warn() {} },
  effect(fn) { fn() },
  on(event, handler) { hooks.set(event, handler) },
  setInterval() { intervalCalls += 1; return {} },
  get(name) { return name === 'agents' ? agentsStub : undefined },
  agents: agentsStub,
  webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
  systemPrompt: { section(section) { promptSections.push(section); return () => {} } },
}

/** 调用已注册路由；body 为 POST 载荷。 */
/** 写令牌：从 /guard 端点取（与真实客户端面板同路径）。 */
let writeToken = null

/**
 * 调用已注册路由。
 * @param opts.headers - 额外请求头；POST 默认自动带上 content-type 与令牌（模拟同源客户端）。
 * @param opts.omitAuth - 为 true 时不带令牌/内容类型（用于验证鉴权拒绝）。
 */
async function callRoute(path, { method = 'GET', url, body, rawBody, remoteAddress = '127.0.0.1', headers, omitAuth = false } = {}) {
  const route = routes.get(path)
  if (route === undefined) throw new Error(`路由未注册: ${path}（已注册：${[...routes.keys()].join(', ')}）`)
  let status = 200
  let payload
  const res = {
    writeHead(code) { status = code },
    end(chunk) { if (chunk !== undefined) payload = JSON.parse(String(chunk)) },
  }
  const listeners = {}
  let finalHeaders = { ...(headers ?? {}) }
  if (method === 'POST' && !omitAuth) {
    finalHeaders = { 'content-type': 'application/json', 'x-wbc-token': writeToken ?? '', ...finalHeaders }
  }
  const req = {
    method,
    url: url ?? path,
    socket: { remoteAddress },
    headers: finalHeaders,
    on(event, cb) { listeners[event] = cb },
  }
  const promise = route.handler(req, res)
  if (method === 'POST') {
    // rawBody（Buffer）用于**字节级**测试：验证非法 UTF-8 会被显式打回
    if (rawBody !== undefined) {
      if (listeners.data !== undefined) listeners.data(rawBody)
    } else if (listeners.data !== undefined) {
      listeners.data(JSON.stringify(body ?? {}))
    }
    if (listeners.end !== undefined) listeners.end()
  }
  await promise
  return { status, payload }
}

/** 构造符合官方形状的 pre-step 入参（含实测确认的 agent.id）。 */
/**
 * 构造符合官方形状的 pre-step 入参（含实测确认的 agent.id）。
 * agent.inbox 用最小桩：记录 prepend/remove 调用，供断言「走官方排队路径」。
 */
const inboxCalls = []
function preStepArg(sessionId) {
  return {
    messages: [],
    turn: 1,
    step: 1,
    signal: {},
    agent: {
      id: sessionId,
      inbox: {
        nextStep: [],
        prepend(target, message) { inboxCalls.push({ op: 'prepend', target, message }); this.nextStep.unshift(message) },
        remove(id) { inboxCalls.push({ op: 'remove', id }); return true },
      },
    },
  }
}

/** 构造一个「没有 inbox」的入参，用于验证安全降级。 */
function preStepArgWithoutInbox(sessionId) {
  return { messages: [], turn: 1, step: 1, signal: {}, agent: { id: sessionId } }
}

// ── 真跑 apply ─────────────────────────────────────────────────────────────
const mod = await import('../lib/index.js')
check('宿主入口导出 name', mod.name === '@dsh-external/dsh-harness-wbc', mod.name)
// inject 必须覆盖用到的每个服务：漏一个就会在真机报
// `cannot get property "X" without inject`（2026-10-04 实机踩到 timer 漏声明）
for (const service of ['webServer', 'systemPrompt', 'timer']) {
  check(`inject 声明含 ${service}`, Array.isArray(mod.inject) && mod.inject.includes(service), JSON.stringify(mod.inject))
}

mod.apply(ctx, { scanIntervalMs: 5000 })

// ★ 写端点鉴权（评审 §2.3）：先从 /guard 取令牌（与真实客户端面板同一路径）
const guard = await callRoute(CONST.routePrefix + '/guard')
check('GET /guard 可用', guard.payload?.ok === true, JSON.stringify(guard.payload).slice(0, 90))
check('令牌已生成且非空', typeof guard.payload?.value?.token === 'string' && guard.payload.value.token.length >= 32,
  `len=${String(guard.payload?.value?.token ?? '').length}`)
writeToken = guard.payload?.value?.token ?? ''

// 逐条验证拒绝路径（都必须在**不改任何状态**的情况下被挡下）
// 注意拒因分层：content-type 检查在令牌之前，所以「完全没有头」会被 415 拦下；
// 「有正确 content-type 但无令牌」才会走到令牌层（403）。两条路径都要断言。
const noHeaders = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST', omitAuth: true,
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '应当被拒' },
})
check('无任何头被拒（415，content-type 层）', noHeaders.status === 415,
  `${noHeaders.status} ${JSON.stringify(noHeaders.payload).slice(0, 70)}`)

const noToken = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-wbc-token': '' },
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '应当被拒' },
})
check('有 content-type 但无令牌被拒（403，令牌层）', noToken.status === 403, String(noToken.status))

const badToken = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  headers: { 'x-wbc-token': 'wrong-token-value' },
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '应当被拒' },
})
check('错误令牌被拒（403）', badToken.status === 403, String(badToken.status))

const textPlain = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  headers: { 'content-type': 'text/plain' },
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '应当被拒' },
})
check('text/plain 被拒（415，强制浏览器预检）', textPlain.status === 415, String(textPlain.status))

const crossOrigin = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  headers: { origin: 'https://external.invalid' }, // hardcode-ok: 测试用示意外部来源，不会被真的请求
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '应当被拒' },
})
check('跨源写请求被拒（403）', crossOrigin.status === 403, String(crossOrigin.status))

// 上述四次拒绝之后：信箱必须仍然为空（证明拒绝发生在任何状态变更之前）
const mailEmpty = await callRoute(CONST.routePrefix + '/status')
check('被拒请求未产生任何信箱条目', mailEmpty.payload?.value?.mail?.total === 0,
  JSON.stringify(mailEmpty.payload?.value?.mail))

// ① 会话扫描
const status = await callRoute(CONST.routePrefix + '/status')
check('GET /status 成功', status.payload?.ok === true, JSON.stringify(status.payload).slice(0, 120))
check('扫描到 3 个根会话', status.payload?.value?.roots === 3, String(status.payload?.value?.roots))
check('扫描到 0 个子代理会话', status.payload?.value?.subagents === 0, String(status.payload?.value?.subagents))

// ② 自报身份
// 注意顺序：**发信前必须先自报名号**（用户要求：收件方看信就知道是谁发的）。
// 故这里先把两个根会话都登记好，后面的所有 send 才合法。
const who = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'whoami', sessionId: ROOT_A, yourName: '甲会话', intro: '负责 A 类任务', status: '空闲' },
})
const whoB = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'whoami', sessionId: ROOT_B, yourName: '乙会话', intro: '负责 B 类任务', status: '进行中' },
})
check('乙会话自报成功（发信前置条件）', whoB.payload?.ok === true, JSON.stringify(whoB.payload).slice(0, 80))
// 用户要求：**发信必须先自报名号**，否则收件方只看到一串 id、认不出人。
// ROOT_C 刻意不自报，用它验证这条强制规则。
const anonSend = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_C, to: ROOT_A, kind: 'info', body: '匿名发信应当被拒' },
})
check('未自报名号的会话不能发信（强制先 whoami）', anonSend.payload?.ok === false
  && String(anonSend.payload?.error).includes('先自报名号'),
  JSON.stringify(anonSend.payload).slice(0, 110))
// 信封里必须带上发件人名号，收件方无需查 id。
// 注意：这里**不额外发信**（那会位移后续断言依赖的 m0001/m0002 编号），
// 改为在下面已有的投递响应上核对 fromName。
check('whoami 写入成功', who.payload?.ok === true && who.payload?.value?.name === '甲会话', JSON.stringify(who.payload?.value).slice(0, 100))
// 身份是**自述、非认证**：实现只能校验 id 存在。给不存在的会话登记 → 拒绝。
const ghost = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'whoami', sessionId: 'session-does-not-exist-9999', yourName: '幽灵', intro: '凭空捏造' },
})
check('拒绝为不存在的会话登记身份', ghost.payload?.ok === false,
  JSON.stringify(ghost.payload).slice(0, 90))
check('自报条目带 selfAsserted 标记（提醒是自述而非认证）',
  who.payload?.value?.selfAsserted === true, String(who.payload?.value?.selfAsserted))

const dir = await callRoute(CONST.routePrefix + '/directory')
const dirRows = dir.payload?.value?.sessions ?? []
const rowA = dirRows.find((r) => r.id === ROOT_A)
check('名录含自报名字', rowA?.name === '甲会话', JSON.stringify(rowA).slice(0, 140))
check('名录含自报简介', rowA?.intro === '负责 A 类任务', String(rowA?.intro))
check('未自报会话的 name 为 null（不塞占位文本）', dirRows.find((r) => r.id === ROOT_C)?.name === null,
  String(dirRows.find((r) => r.id === ROOT_C)?.name))
// 真机验收发现的 token 浪费：19 个未自报会话各占 3 行占位 ⇒ 已改为只列已自报者 + 报数量
check('名录只逐个列出已自报会话（token 经济）',
  dirRows.filter((r) => r.name !== null || r.intro !== null).length === 2,
  `已自报 ${dirRows.filter((r) => r.name !== null || r.intro !== null).length} / 共 ${dirRows.length}`)

// ③ 投递 → 注入
const sentInfo = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '请把 A 类任务进度同步给我' },
})
check('info 类投递成功', sentInfo.payload?.ok === true && sentInfo.payload?.value?.id === 'm0001',
  JSON.stringify(sentInfo.payload?.value).slice(0, 100))
// 用户要求：信件必须记录发件人名号快照，收件方看信就知道是谁发的
check('信件记录发件人名号快照', sentInfo.payload?.value?.fromName === '乙会话',
  String(sentInfo.payload?.value?.fromName))

const sentReq = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'request', action: 'archive-subagents', body: '请求归档子代理残留' },
})
check('request 类投递成功', sentReq.payload?.ok === true && sentReq.payload?.value?.id === 'm0002',
  JSON.stringify(sentReq.payload?.value).slice(0, 100))

const badReq = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'request', action: 'rm-rf', body: 'x' },
})
check('非法 action 被拒绝', badReq.payload?.ok === false, JSON.stringify(badReq.payload).slice(0, 100))

const preStep = hooks.get('agent/pre-step')
check('已注册 agent/pre-step 钩子', typeof preStep === 'function')

// 对 ROOT_A 触发（应把名录 + 两条消息排队进 agent.inbox）
// 注意：注入走官方 inbox 排队路径，**不再**改写 decision.messages（避免污染同 waterfall 的其它监听者）
inboxCalls.length = 0
const decision = await preStep(preStepArg(ROOT_A), async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '原始消息' }] }] }))
check('decision 未被改写（messages 仍是原样）',
  (decision?.messages ?? []).length === 1 && decision.messages[0].content[0].text === '原始消息',
  JSON.stringify((decision?.messages ?? []).map((m) => m.content?.[0]?.text)))
check('decision.kind 保留', decision?.kind === 'enter', String(decision?.kind))
const prepends = inboxCalls.filter((c) => c.op === 'prepend')
check('通过 agent.inbox.prepend 排队', prepends.length === 1, JSON.stringify(inboxCalls.map((c) => c.op)))
check('排队目标为 next-step', prepends[0]?.target === 'next-step', String(prepends[0]?.target))
const queuedText = prepends[0]?.message?.content?.[0]?.text ?? ''
check('排队内容包含会话名录', queuedText.includes('会话名录'), queuedText.slice(0, 80))
// ★ 回归（2026-10-05 真机事故）：官方 inbox 去重按 message.id 判重，`undefined` 会被当成同一条，
//   与唤醒消息同时待取即抛 `message "undefined" is already pending` ⇒ **整轮运行失败**。
check('注入消息带唯一 id（否则官方 inbox 去重会把两条无名消息撞成一条）',
  typeof prepends[0]?.message?.id === 'string' && prepends[0].message.id.length > 0,
  String(prepends[0]?.message?.id))
check('排队内容包含跨会话消息', queuedText.includes('请把 A 类任务进度同步给我'))
check('排队内容包含需授权请求', queuedText.includes('需你授权') && queuedText.includes('archive-subagents'))
// 不可信边界标记（评审回应 §6）：信箱内容是外部输入，必须被显式标注
check('信箱消息带不可信边界标记（含「未经核实」）',
  queuedText.includes('未经核实') && queuedText.includes('WBC-消息结束'),
  queuedText.slice(queuedText.indexOf('WBC') - 10, queuedText.indexOf('WBC') + 60))

// 对 ROOT_B 触发：**新会话首次必注**（这是 §2.4 修复后的正确语义）
// 旧实现用一份全局节流状态 ⇒ 5 分钟窗口内只有第一个会话拿得到名录，其余全被跳过；
// 旧自检还把这个 bug 当成正确行为锁定了，所以这里显式断言「B 也能拿到」。
inboxCalls.length = 0
const decisionB = await preStep(preStepArg(ROOT_B), async () => ({ kind: 'enter', messages: [] }))
const queuedB = inboxCalls.filter((c) => c.op === 'prepend')
check('新会话（ROOT_B）首次也拿到名录', queuedB.length === 1, JSON.stringify(queuedB.map((c) => c.op)))
// ROOT_B 未自报 ⇒ 名录里没有它自己的条目（已自报的只有 ROOT_A）；
// 但名录注入本身必须到达，并给出「另有多少会话未自报」的计数。
const dirTextB = queuedB[0]?.message?.content?.[0]?.text ?? ''
check('名录注入到达新会话且列出已自报者', dirTextB.includes('甲会话'), dirTextB.slice(0, 90))
check('名录给出未自报会话计数（不逐个列占位）',
  dirTextB.includes('未自报名字/简介'), dirTextB.slice(-90))

// 同一会话在同一窗口内**不**重复注入（按会话节流生效）
inboxCalls.length = 0
await preStep(preStepArg(ROOT_B), async () => ({ kind: 'enter', messages: [] }))
check('同会话同窗口内不重复注入', inboxCalls.filter((c) => c.op === 'prepend').length === 0,
  JSON.stringify(inboxCalls.map((c) => c.op)))

// 缺 agent.id 时不得崩，且不排队
inboxCalls.length = 0
const decisionNoAgent = await preStep({ messages: [], turn: 1, step: 1, signal: {} }, async () => ({ kind: 'enter', messages: [] }))
check('缺 agent.id 时安全跳过', decisionNoAgent?.kind === 'enter' && inboxCalls.length === 0,
  JSON.stringify(decisionNoAgent).slice(0, 90))

// agent 存在但 inbox 缺失时也不得崩（安全降级，不污染 decision）
inboxCalls.length = 0
const decisionNoInbox = await preStep(preStepArgWithoutInbox(ROOT_A), async () => ({ kind: 'enter', messages: [] }))
check('agent.inbox 缺失时安全降级', decisionNoInbox?.kind === 'enter' && (decisionNoInbox?.messages ?? []).length === 0,
  JSON.stringify(decisionNoInbox).slice(0, 90))

// 校验投递状态：/mail 是 POST 端点（GET 会 405），故用 POST 读；并用 /status 交叉验证计数
const mailAfter = await callRoute(CONST.routePrefix + '/mail', { method: 'POST', body: { op: 'rescan' } })
check('POST /mail 可用（rescan）', mailAfter.payload?.ok === true, JSON.stringify(mailAfter.payload).slice(0, 90))

const statusAfter = await callRoute(CONST.routePrefix + '/status')
const mailCounts = statusAfter.payload?.value?.mail ?? {}
check('投递后 delivered 计数为 2', mailCounts.delivered === 2, JSON.stringify(mailCounts))
check('投递后 pending 清零', mailCounts.pending === 0, JSON.stringify(mailCounts))
check('信箱总数为 2', mailCounts.total === 2, JSON.stringify(mailCounts))

// ★ 关键回归断言：排队进 inbox 的每条 message 必须带合法 source
// 2026-10-04 事故：只写 { role, content }、缺 source ⇒ v4 判 corrupt ⇒ 8 条会话永久打不开。
// 旧自检从未断言此项（所以没拦住它），这里补上；并复用宿主导出的同一份校验函数（不写第二副本）。
check('messageSourceProblem 已导出（自检复用同一规则）', typeof mod.messageSourceProblem === 'function')
// 重新触发一次并收集所有排队消息（inboxCalls 在上一次断言后被清过，故再跑一遍完整流程）
inboxCalls.length = 0
await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: '第二条：验证 source' },
})
await preStep(preStepArg(ROOT_A), async () => ({ kind: 'enter', messages: [] }))
const queued = inboxCalls.filter((c) => c.op === 'prepend').map((c) => c.message)
check('本轮确有排队消息可供校验', queued.length >= 1, String(queued.length))
for (const [i, m] of queued.entries()) {
  const problem = typeof mod.messageSourceProblem === 'function' ? mod.messageSourceProblem(m) : 'validator 未导出'
  check(`排队消息[${i}] 的 source 合规`, problem === null, problem ?? JSON.stringify(m.source))
}

// ④ 授权握手
const wrongDecider = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'decide', id: 'm0002', approved: true, decider: ROOT_B },
})
check('非目标会话裁决被拒绝',
  wrongDecider.payload?.ok === false && String(wrongDecider.payload?.error).includes('只有目标会话'),
  JSON.stringify(wrongDecider.payload).slice(0, 130))

const rightDecider = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'decide', id: 'm0002', approved: true, decider: ROOT_A },
})
check('目标会话裁决成功', rightDecider.payload?.ok === true && rightDecider.payload?.value?.status === 'approved',
  JSON.stringify(rightDecider.payload?.value).slice(0, 100))

const infoDecide = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'decide', id: 'm0001', approved: true, decider: ROOT_A },
})
check('对 info 类裁决被拒绝', infoDecide.payload?.ok === false, JSON.stringify(infoDecide.payload).slice(0, 100))

// ⑦ refs（文件引用）—— 评审回应 §1②：只传路径、不传内容
// 路径必须是**绝对**的（实现如此要求）；这里用 path.resolve 生成平台无关的绝对路径，
// 避免在测试里写死盘符。
const STUB_REF_A = resolve('wbc-stub', 'card-a.png')
const STUB_REF_B = resolve('wbc-stub', 'card-b.png')
const refOk = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: {
    op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info',
    body: '这几张卡面请你接手处理',
    refs: [STUB_REF_A, STUB_REF_B],
  },
})
check('合法 refs 被接受', refOk.payload?.ok === true && (refOk.payload?.value?.refs ?? []).length === 2,
  JSON.stringify(refOk.payload?.value?.refs))

const refRelative = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: 'x', refs: ['relative/path.png'] },
})
check('相对路径 refs 被拒绝', refRelative.payload?.ok === false, JSON.stringify(refRelative.payload).slice(0, 90))

const refControl = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: 'x', refs: ['/abs/with\nnewline.png'] },
})
check('含控制字符的 refs 被拒绝', refControl.payload?.ok === false, JSON.stringify(refControl.payload).slice(0, 90))

const refTooMany = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: {
    op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: 'x',
    refs: Array.from({ length: 40 }, (_, i) => `/abs/f${i}.png`),
  },
})
check('超量 refs 被拒绝', refTooMany.payload?.ok === false, JSON.stringify(refTooMany.payload).slice(0, 90))

const bodyTooLong = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_B, to: ROOT_A, kind: 'info', body: 'x'.repeat(9000) },
})
check('超长正文被拒绝', bodyTooLong.payload?.ok === false, JSON.stringify(bodyTooLong.payload).slice(0, 90))

// 渲染：refs 应作为「仅路径」清单出现在注入内容里
inboxCalls.length = 0
await preStep(preStepArg(ROOT_A), async () => ({ kind: 'enter', messages: [] }))
const refText = inboxCalls.filter((c) => c.op === 'prepend').map((c) => c.message?.content?.[0]?.text ?? '').join('\n')
check('refs 路径出现在注入内容中', refText.includes('card-a.png') && refText.includes('card-b.png'),
  refText.slice(0, 140))
check('refs 标注为「仅路径，未附内容」', refText.includes('仅路径'), refText.slice(0, 140))

// ⑥ claim 租约（评审回应 §1 最缺的原语）
const RESOURCE = 'repo:stub-mod'
const claimA = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'claim', resource: RESOURCE, holder: ROOT_A, ttlSec: 60, note: '改卡面' },
})
check('A 申请租约成功', claimA.payload?.ok === true && claimA.payload?.value?.acquired === true,
  JSON.stringify(claimA.payload?.value).slice(0, 110))

const claimB = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'claim', resource: RESOURCE, holder: ROOT_B, ttlSec: 60 },
})
check('B 申请同一资源被冲突拒绝', claimB.payload?.value?.acquired === false
  && claimB.payload?.value?.heldBy === ROOT_A, JSON.stringify(claimB.payload?.value).slice(0, 130))
check('冲突响应带剩余毫秒', typeof claimB.payload?.value?.remainingMs === 'number',
  String(claimB.payload?.value?.remainingMs))

const releaseByOther = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'release', resource: RESOURCE, holder: ROOT_B },
})
check('非持有者不能释放租约', releaseByOther.payload?.value?.released === false,
  JSON.stringify(releaseByOther.payload?.value).slice(0, 100))

// TTL 上限封顶：请求 10 天应被压到 24 小时（保证「写者死掉自动释放」不失效）
const claimLong = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'claim', resource: 'repo:ttl-cap-test', holder: ROOT_A, ttlSec: 864000 },
})
check('TTL 被上限封顶（≤86400 秒）', claimLong.payload?.value?.claim?.ttlSec === 86400,
  String(claimLong.payload?.value?.claim?.ttlSec))

const claimsList = await callRoute(CONST.routePrefix + '/claims')
check('GET /claims 列出有效租约', (claimsList.payload?.value?.total ?? 0) >= 2,
  JSON.stringify(claimsList.payload?.value?.items?.map((c) => c.resource)))

const diagClaims = await callRoute(CONST.routePrefix + '/diagnose')
const claimFinding = (diagClaims.payload?.value?.findings ?? []).find((f) => f.area === 'claims')
check('诊断包含 claims 项', claimFinding !== undefined, JSON.stringify((diagClaims.payload?.value?.findings ?? []).map((f) => f.area)))
// 持有者 ROOT_A/ROOT_B 都是真实扫描到的会话 ⇒ 不应被判为僵死写者
check('持有者均在会话列表内（不误报僵死）', claimFinding?.level === 'info', String(claimFinding?.level))

const releaseByOwner = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'release', resource: RESOURCE, holder: ROOT_A },
})
check('持有者本人释放成功', releaseByOwner.payload?.value?.released === true,
  JSON.stringify(releaseByOwner.payload?.value).slice(0, 100))

// ⑤ 边界
const forbidden = await callRoute(CONST.routePrefix + '/status', { remoteAddress: '192.168.1.9' })
check('非回环访问被拒', forbidden.status === 403 && forbidden.payload?.ok === false, String(forbidden.status))
const unknownOp = await callRoute(CONST.routePrefix + '/mail', { method: 'POST', body: { op: 'nope' } })
check('未知 op 返回 400', unknownOp.status === 400 && unknownOp.payload?.ok === false, String(unknownOp.status))

// ⑨ 编码防护（另一会话 m0007 的量化报告：早期发送端把中文写成了 '?'/U+FFFD）
// 服务端至少要**显式打回**，而不是静默落库损坏数据。
const badCharset = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=gbk' },
  body: { op: 'send', from: ROOT_A, to: ROOT_B, kind: 'info', body: '中文' },
})
check('非 UTF-8 charset 被拒（415）', badCharset.status === 415,
  `${badCharset.status} ${JSON.stringify(badCharset.payload).slice(0, 80)}`)

const utf8Charset = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: { op: 'send', from: ROOT_A, to: 'session-enc-ok', kind: 'info', body: '中文完好' },
})
check('显式 charset=utf-8 被接受', utf8Charset.payload?.ok === true && utf8Charset.payload?.value?.body === '中文完好',
  String(utf8Charset.payload?.value?.body))

// 字节级：GBK 编码的「中文」二字（0xD6 0xD0 0xCE 0xC4）不是合法 UTF-8
const gbkBytes = Buffer.from([0x7b, 0x22, 0x6f, 0x70, 0x22, 0x3a, 0x22, 0x73, 0x65, 0x6e, 0x64, 0x22, 0x2c,
  0x22, 0x62, 0x6f, 0x64, 0x79, 0x22, 0x3a, 0x22, 0xd6, 0xd0, 0xce, 0xc4, 0x22, 0x7d])
const illegalUtf8 = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST', rawBody: gbkBytes,
})
check('非法 UTF-8 字节被显式打回（不静默产出替换字符）',
  illegalUtf8.status === 400 && String(illegalUtf8.payload?.error).includes('UTF-8'),
  `${illegalUtf8.status} ${String(illegalUtf8.payload?.error).slice(0, 90)}`)

// 纵深防御：正文里出现 U+FFFD 替换字符也拒绝
const replacement = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: 'session-enc-bad', kind: 'info', body: '上游已损坏\uFFFD的正文' },
})
check('正文含 U+FFFD 被拒（上游已损坏）', replacement.payload?.ok === false,
  JSON.stringify(replacement.payload).slice(0, 100))

// ⑧ 自动唤醒（用户要求：信件收到的会话自动处理 + 防循环 + 每条信只触发一次）
// 两条路径都要测：
//   · 会话已挂载（宿主持有句柄）→ agents.get() 拿到 live agent → followup（入队+唤醒）
//   · 会话未挂载 → 退回 agents.resume()（实测会被"已持有写句柄"拒绝）
const FRESH = 'session-wake-probe-0001'
// 注册一个"已挂载"的 agent 桩，走 followup 路径
liveAgents.set(FRESH, { followup(message) { followupCalls.push(message) } })

wakeCalls.length = 0
followupCalls.length = 0
const wakeMail = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: FRESH, kind: 'info', priority: 'urgent', body: '自动唤醒测试' },
})
await settleWakes()
check('投递成功', wakeMail.payload?.ok === true, JSON.stringify(wakeMail.payload).slice(0, 80))
check('已挂载会话走 followup（入队 + 唤醒）', followupCalls.length === 1,
  `followup=${followupCalls.length} resume=${wakeCalls.length}`)
check('未对已挂载会话重复 resume', wakeCalls.length === 0, String(wakeCalls.length))
check('唤醒消息带合规 source（否则会写坏会话日志）',
  followupCalls[0] !== undefined && mod.messageSourceProblem(followupCalls[0]) === null,
  String(followupCalls[0] === undefined ? '未调用' : mod.messageSourceProblem(followupCalls[0])))

// ★ 回归：唤醒消息必须**直接携带信件正文**。
//   2026-10-04 实测缺陷：唤醒只发「你有新消息，请去取」这类触发语，而信封要等
//   pre-step 落到 next-step —— 那时当前步骤已领取完消息，收件方只看到触发语、
//   拿不到内容（对端会话如实报告：「内容没有出现在我的上下文里」）。故必须含正文。
const wakeText = followupCalls[0]?.content?.[0]?.text ?? ''
check('唤醒消息含信件正文（修复「只看到触发语、看不到内容」）',
  wakeText.includes('自动唤醒测试'), wakeText.slice(0, 100))
check('唤醒消息含不可信边界标记',
  wakeText.includes(CONST.envelopeOpenMarker ?? 'WBC-跨会话消息') , wakeText.slice(0, 60))
check('唤醒消息含消息 id（便于回执与裁决）',
  wakeText.includes('m00'), wakeText.slice(-90))
check('走 followup 时信件被标记已投递',
  (await callRoute(CONST.routePrefix + '/mail', { url: CONST.routePrefix + '/mail?to=' + FRESH }))
    .payload?.value?.items?.every((m) => m.status === 'delivered') === true, '')

// ★ 并发守卫回归：唤醒记账在 await 之后写，于是「检查→await→记账」之间有间隙。
//   投递路径与补投路径可能同时进入 ⇒ 同一封信被 followup 两次。
//   在途集合把判定与占位做成同步原子，这里验证并发只产生一次 followup。
const CONCURRENT = 'session-wake-probe-concurrent'
let concurrentFollowups = 0
/** 捕获唤醒消息本体，用于断言它带唯一 id（见下方回归说明）。 */
let wakeMsgForId
liveAgents.set(CONCURRENT, { followup(msg) { concurrentFollowups += 1; wakeMsgForId = msg } })
const concMail = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: CONCURRENT, kind: 'info', body: '并发守卫测试（不写 priority）' },
})
const concId = concMail.payload?.value?.id
// 同一时刻并发触发两次 retry（中间不 await）。
// ★ 修正说明（2026-10-05）：旧写法是「await 投递 → 再 await 一次 retry」，那**不是并发** ——
//   它过去能通过，是因为唤醒冷却挡住了第二次；冷却按用户决策删除后立刻暴露了这个事实。
//   在途守卫要防的是「同一时刻的并发进入」，所以必须用 Promise.all 同时打两次。
//   （retry 按设计会重置 wakeAttempts，因此这里测的正是 in-flight 占位本身。）
if (concId !== undefined) {
  await Promise.all([
    callRoute(CONST.routePrefix + '/mail', { method: 'POST', body: { op: 'retry', id: concId } }),
    callRoute(CONST.routePrefix + '/mail', { method: 'POST', body: { op: 'retry', id: concId } }),
  ])
}
await settleWakes()
// ★ 契约变更说明（2026-10-05，用户决策：删除唤醒冷却）：
//   旧断言是「并发只产生 1 次 followup」—— 它**靠冷却兜住**，不是靠代码正确性。
//   冷却删除后真实语义是：
//     · **自动路径**（投递、周期补投）对同一封信最多唤醒一次 —— 由 item.wakeAttempts 保证
//       （该记账已改为**同步占位**，见 index.js 的 wakeForMail）；
//     · **显式 `op:'retry'`** 是调用方主动要求再试，按设计会重置 wakeAttempts ⇒ 每次 retry
//       都会再唤醒一次。是否重试由调用方决定（与"判断责任在发信方"同一思路）。
//   因此这里断言：两次显式 retry ⇒ 恰好两次唤醒（既不多也不少）。
check('显式 retry 每次都真的再唤醒一次（自动路径仍受 wakeAttempts 限制）',
  concurrentFollowups === 2, `followup=${concurrentFollowups}`)
// ★ 回归（2026-10-05 真机事故）：唤醒消息与 pre-step 注入同时入队时，
//   两条 `id: undefined` 会被官方 inbox 判为同一条 ⇒ 抛错 ⇒ **本轮运行失败**。
check('唤醒消息带唯一 id（缺 id 会与注入消息撞号并使整轮失败）',
  typeof wakeMsgForId?.id === 'string' && wakeMsgForId.id.length > 0,
  String(wakeMsgForId?.id))

// ★ 缺省值与 normal 的双向用例（2026-10-05 用户决策：**不写 priority = urgent = 会叫醒**）。
//   上面 CONCURRENT 那封**没有写 priority** ⇒ 它被唤醒，即证明缺省是"会叫醒"。
//   这里反向验证：同一个**有 live agent** 的会话，收到**显式 normal** 时不应被唤醒。
const beforeNormal = concurrentFollowups
await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: CONCURRENT, kind: 'info', priority: 'normal', body: '显式 normal 不应唤醒' },
})
await settleWakes()
check('显式 normal 不唤醒（缺省已是 urgent，所以"不打扰"必须显式声明）',
  concurrentFollowups === beforeNormal, `followup ${beforeNormal} → ${concurrentFollowups}`)

// 未挂载的会话 → **不**退回 resume（2026-10-05 修正）
//
// 旧断言把坏行为钉成了契约。实测（用户截图 + wbc.log L89）：resume 只装载会话、
// **不安装模型控制**，收信方一跑轮次就在
//   prompt variable "{{model}}" has no value for this assembly (section "deployment:persona-prefix")
// 处抛错 —— 会话状态被破坏，而插件还把那记成成功，写信方以为已送达（信实际永远 pending）。
// 官方可行形态必须在 setup 里装 AcpModelControl，而它是 ACP 应用内部件、插件拿不到
// ⇒ 插件侧**没有**冷启动对方轮次的安全路径。
// 正确契约：一次 resume 都不发；如实记为未唤醒，信件留在信箱等对方自己的回合（pre-step 送达）。
const RESUME_ONLY = 'session-wake-probe-0009'
wakeCalls.length = 0
followupCalls.length = 0
await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: RESUME_ONLY, kind: 'info', priority: 'urgent', body: '未挂载会话唤醒测试' },
})
await settleWakes()
check('未挂载会话不做 resume 兜底（旧行为会让对方轮次在 persona-prefix 装配处失败）',
  wakeCalls.length === 0,
  'resume 调用=' + String(wakeCalls.length) + ' ' + JSON.stringify(wakeCalls.map((c) => c.resumeSessionId)))

// 同一条信不得二次唤醒
followupCalls.length = 0
await settleWakes()
check('同一条信不会重复唤醒', followupCalls.length === 0, String(followupCalls.length))

// 唤醒门控（**用户设计 2026-10-05**）：只有「紧急」信件才叫醒收信方；「正常」只排队。
// 旧的「hop≥4 不唤醒」判据已废弃 —— 用户判断 hop 深度对 AI 之间的信箱不必要。
const HOPPED = 'session-wake-probe-0002'
followupCalls.length = 0
wakeCalls.length = 0
const hopMail = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: HOPPED, kind: 'info', priority: 'normal', body: '正常优先级不唤醒测试', hop: 4 },
})
await settleWakes()
// 注：本用例的会话**没有** live agent，所以它同时受"normal 不唤醒"与"无 live agent 不唤醒"
// 两条约束；真正区分 normal 的用例在 CONCURRENT 那段（那里注册了 live agent）。
check('「normal」不唤醒（缺省已改为 urgent，显式 normal 才不打扰）',
  followupCalls.length === 0 && wakeCalls.length === 0 && hopMail.payload?.ok === true,
  `followup=${followupCalls.length} resume=${wakeCalls.length} hop=${hopMail.payload?.value?.hop}`)
check('hop 已随信件持久化', hopMail.payload?.value?.hop === 4, String(hopMail.payload?.value?.hop))

// 唤醒失败不得影响投递本身（失败要记日志，但信件仍入队）
agentsStub.failNext = 'session/writer-held'
const FAILED = 'session-wake-probe-0003'
wakeCalls.length = 0
const failMail = await callRoute(CONST.routePrefix + '/mail', {
  method: 'POST',
  body: { op: 'send', from: ROOT_A, to: FAILED, kind: 'info', priority: 'urgent', body: '唤醒失败测试' },
})
await settleWakes()
check('唤醒失败时投递仍然成功', failMail.payload?.ok === true && failMail.payload?.value?.status === 'pending',
  JSON.stringify(failMail.payload?.value?.status))
// 唤醒结果是**响应之后**异步写回的，所以要看持久化状态而不是响应快照
const mailAfterFail = await callRoute(CONST.routePrefix + '/mail', {
  url: CONST.routePrefix + '/mail?to=' + FAILED,
})
const failedItem = (mailAfterFail.payload?.value?.items ?? []).find((m) => m.id === failMail.payload?.value?.id)
check('唤醒失败被记录在信上（不静默吞掉）',
  failedItem?.wakeResult === 'error', String(failedItem?.wakeResult))
check('唤醒尝试次数已持久化（重启也不会重复唤醒）',
  failedItem?.wakeAttempts === 1, String(failedItem?.wakeAttempts))

const diag = await callRoute(CONST.routePrefix + '/diagnose')
check('诊断返回 findings', Array.isArray(diag.payload?.value?.findings) && diag.payload.value.findings.length > 0,
  JSON.stringify((diag.payload?.value?.findings ?? []).map((f) => f.area)))
check('已裁决后授权待决清空',
  !(diag.payload?.value?.findings ?? []).some((f) => f.area === 'authorization'),
  JSON.stringify((diag.payload?.value?.findings ?? []).map((f) => f.area)))

const rescan = await callRoute(CONST.routePrefix + '/mail', { method: 'POST', body: { op: 'rescan' } })
check('rescan 成功', rescan.payload?.ok === true && rescan.payload?.value?.sessions === 3, JSON.stringify(rescan.payload?.value))
check('已注册 systemPrompt 公告', promptSections.length === 1 && String(promptSections[0]?.name).includes('dsh-harness-wbc'),
  JSON.stringify(promptSections.map((s) => s.name)))
check('已注册周期扫描定时器', intervalCalls === 1, String(intervalCalls))

// 持久化：信箱与注册表落盘
check('mailbox.json 已落盘', existsSync(join(sandbox, 'harness-wbc', 'mailbox.json')))
check('sessions.json 已落盘', existsSync(join(sandbox, 'harness-wbc', 'sessions.json')))

try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
check('沙箱已清理', !existsSync(sandbox))

console.log('--- 宿主自检结果 ---')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)
process.exit(failed === 0 ? 0 : 1)
