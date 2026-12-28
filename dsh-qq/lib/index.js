/**
 * dsh-qq —— QQ 遥控模式。
 *
 * 后台抓取 Windows 通知总线（UserNotificationListener）里的 QQ 通知，
 * 每条消息落盘到 inbox 目录（避免每条消息都进上下文烧 token），
 * 来自「我的手机」的指令立刻 followup 唤醒本会话。
 *
 * 为什么是通知总线而不是截屏/协议端：
 * - 实测（2026-11-27）QQ 的通知确实进总线；`UserNotificationListener` 在本机
 *   非打包进程下 GetAccessStatus() 直接是 Allowed，不需要 AUMID、不需要打包；
 * - 通知对象里同时有发送者（我的手机）与正文，不用 OCR；
 * - QQ 收进托盘 / 屏幕锁定都不影响（锁屏只影响横幅显示，不影响通知对象）。
 *
 * 写入（回复）不在本版范围：QQ 输入框是 Chromium，投递 WM_CHAR 无效，只能走
 * 真实键鼠，而锁屏时输入被系统切断 —— 回复仍需要人在/未锁屏。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { sendText, connect } from './mail.js'

export const name = 'dsh-qq'
export const inject = ['tools']

const HERE = dirname(fileURLToPath(import.meta.url))
const WATCHER = join(HERE, '..', 'scripts', 'qq-watch.ps1')
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

const LIMITS = { pollMin: 200, pollMax: 10000, buffer: 500, restarts: 3 }

/**
 * 工具描述两套：full 给调试/别的会话，terse 给 QQ 遥控模式。
 * 手法借鉴 dsh-claude-preset 的作用域级描述覆盖 —— 但这里不碰 agent.ctx 的
 * 内部对象身份（它那个做法会让 glob/grep 的溢出 spill 失效），
 * 而是直接在注册前换字符串，零副作用。
 * 这些描述每轮都进上下文，四条加起来 terse 比 full 省 ~1.1k 字符。
 */
const DESCRIPTIONS = {
  full: {
    qq_start: 'Start the QQ notification watcher and bind this session as the wake target. Details: tool-manual.md §十八.',
    qq_status: 'Report watcher state (running / received / wake attempts+errors / last error). Details: tool-manual.md §十八.',
    qq_inbox: 'Read buffered QQ messages. Details: tool-manual.md §十八.',
    qq_stop: 'Stop the watcher; files already written are kept. Details: tool-manual.md §十八.',
    qq_reply: 'Send the reply to the phone as an email through QQ Mail (writing into the QQ client is impossible). Details: tool-manual.md §十八.',
  },
  terse: {
    qq_start: '启动 QQ 抓取并把本会话绑成唤醒目标；只有 wake_senders（默认「我的手机」）会叫醒你。详见手册 §十八。（start watcher / 手机遥控）',
    qq_status: '抓取器状态：在跑没、收了几条、唤醒成功/失败、最近错误。排查“为什么没反应”先看它。详见 §十八。（status / 诊断）',
    qq_inbox: '读已到的 QQ 消息；consume 清空缓冲，磁盘 jsonl 不删。详见 §十八。（read messages / 收件箱）',
    qq_stop: '停止抓取，已落盘消息保留、重启不重放。详见 §十八。（stop / 关闭监听）',
    qq_reply: '把结果用 QQ 邮箱发回手机——QQ 客户端写不进去。probe=true 只测登录。详见 §十八。（reply by email / 回信）',
  },
}

/** 一个宿主进程里只跑一个抓取器。 */
const state = {
  child: null,
  pid: null,
  agent: null,
  sessionId: null,
  inboxDir: null,
  appName: 'QQ',
  pollMs: 1000,
  wakeSenders: ['我的手机'],
  messages: [],
  received: 0,
  woken: 0,
  wakeAttempts: 0,
  wakeErrors: 0,
  lastWakeAt: null,
  restarts: 0,
  lastError: null,
  startedAt: null,
  baseline: null,
}

function ensureInbox() {
  const dir = join(tmpdir(), 'dsh-qq', 'inbox')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 邮件回信配置：`~/.dsh/dsh-qq/mail.json`。
 * 授权码只从文件读，绝不回显、绝不进日志 —— 它是 QQ 邮箱的 SMTP 授权码，等同密码。
 */
function mailConfigPath() {
  return join(homedir(), '.dsh', 'dsh-qq', 'mail.json')
}

function readMailConfig() {
  const file = mailConfigPath()
  if (!existsSync(file)) return { file, missing: true }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    return { file, error: `mail.json 不是合法 JSON：${error.message}` }
  }
  const user = String(parsed.user ?? '').trim()
  const authCode = String(parsed.authCode ?? '').trim()
  const to = String(parsed.to ?? user).trim()
  const host = String(parsed.host ?? 'smtp.qq.com').trim()
  const port = Number(parsed.port ?? 465)
  if (!user || !authCode) return { file, error: 'mail.json 里 user / authCode 还没填' }
  return { file, user, authCode, to, host, port }
}

function dayFile(dir) {
  const d = new Date()
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return join(dir, `qq-${stamp}.jsonl`)
}

function persist(message) {
  try {
    appendFileSync(dayFile(state.inboxDir), `${JSON.stringify(message)}\n`, 'utf8')
    writeFileSync(join(state.inboxDir, 'latest.json'), JSON.stringify(message, null, 2), 'utf8')
  } catch (error) {
    state.lastError = `persist failed: ${error.message}`
  }
}

/**
 * followup() 吃的是**消息对象**，不是字符串。
 * 传字符串的后果（2026-11-27 实测，用户报的）：agent loop 拿到输入第一件事是读
 * `.kind` 判类型 → 读 undefined 的属性 → 抛异常 → 整轮 16ms 内结束，内容从未进入
 * 上下文；而计数发生在崩溃之前，所以状态显示“唤醒成功”，实际空转。
 *
 * 契约逐条对过（不是猜的，照 `dsh-harness-wbc` 的同一处用法与官方 v4 校验）：
 * - `id` 必须唯一，否则与已 pending 的消息撞名，inbox 直接报错；
 * - `source` 必须是对象且 `kind` 非空，且不能等于 `'plugin'`（退役写法）；
 *   缺 `source` 会让会话被判 corrupt —— 实测过 8 条会话永久打不开。
 */
const RUN_ID = Date.now().toString(36)
let wakeSeq = 0

function buildTrigger(text) {
  return {
    id: `dsh-qq-${RUN_ID}-${++wakeSeq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-qq' },
  }
}

/** 复刻官方 v4 的 source 校验：不合格就拒绝注入，绝不写坏会话。 */
function triggerProblem(trigger) {
  const source = trigger?.source
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return 'source missing or not an object'
  if (typeof source.kind !== 'string' || source.kind.length === 0) return 'source.kind is empty'
  if (source.kind === 'plugin') return "source.kind === 'plugin' is retired"
  return null
}

/** 唤醒本会话：直接用 qq_start 时捕获的 live agent，不解析、不重查。 */
function wake(message) {
  const agent = state.agent
  if (!agent || typeof agent.followup !== 'function') {
    state.lastError = 'no live agent to wake (the session that ran qq_start is gone)'
    return false
  }
  const stamp = new Date(message.at).toLocaleTimeString('zh-CN')
  const text = `[QQ 指令] ${message.sender} · ${stamp}\n${message.body}`
  const trigger = buildTrigger(text)
  const problem = triggerProblem(trigger)
  if (problem !== null) {
    state.lastError = `refused to inject: ${problem}`
    state.wakeErrors++
    return false
  }
  state.wakeAttempts++
  try {
    agent.followup(trigger)
    // 只在这里计数：followup 抛错时不算唤醒成功
    state.woken++
    state.lastWakeAt = new Date().toISOString()
    return true
  } catch (error) {
    state.wakeErrors++
    state.lastError = `followup failed: ${error.message}`
    return false
  }
}

function onLine(raw, ctx) {
  const line = raw.trim()
  if (!line) return
  let payload
  try {
    payload = JSON.parse(line)
  } catch {
    return
  }
  if (payload.type === 'baseline') {
    state.baseline = { count: payload.count, replay: payload.replay }
    return
  }
  if (payload.type === 'error') {
    state.lastError = `watcher: ${payload.message}`
    return
  }
  if (payload.type !== 'message') return

  const message = {
    id: payload.id,
    at: payload.time,
    sender: payload.sender ?? '',
    body: payload.body ?? '',
    app: payload.app ?? '',
  }
  state.messages.push(message)
  state.received++
  while (state.messages.length > LIMITS.buffer) state.messages.shift()
  persist(message)

  if (state.wakeSenders.some((want) => message.sender.trim() === want)) wake(message)
}

function spawnWatcher(ctx) {
  if (state.child) return
  if (!existsSync(WATCHER)) throw new Error(`watcher script missing: ${WATCHER}`)
  const child = spawn(
    POWERSHELL,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WATCHER, '-IntervalMs', String(state.pollMs), '-AppName', state.appName],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  state.child = child
  state.pid = child.pid ?? null

  let buffered = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffered += chunk
    let index = buffered.indexOf('\n')
    while (index !== -1) {
      onLine(buffered.slice(0, index), ctx)
      buffered = buffered.slice(index + 1)
      index = buffered.indexOf('\n')
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    state.lastError = `watcher stderr: ${String(chunk).slice(0, 300)}`
  })
  child.on('exit', (code, signal) => {
    state.child = null
    state.pid = null
    if (!state.startedAt) return
    if (state.restarts >= LIMITS.restarts) {
      state.lastError = `watcher exited (${code ?? signal}); restart budget used up`
      return
    }
    state.restarts++
    setTimeout(() => {
      try {
        spawnWatcher(ctx)
      } catch (error) {
        state.lastError = `restart failed: ${error.message}`
      }
    }, 1500)
  })
}

/** 绑定唤醒目标：任何一次 qq 工具调用都会顺手绑上，避免“忘了调 qq_start”。 */
function bindAgent(exec) {
  const agent = exec?.agent
  if (agent && typeof agent.followup === 'function') {
    state.agent = agent
    state.sessionId = String(agent.sessionId ?? agent.session?.id ?? state.sessionId ?? '')
    if (!state.startedAt) state.startedAt = new Date().toISOString()
  }
  return state.agent
}

function status() {
  return {
    running: state.child !== null,
    pid: state.pid,
    appName: state.appName,
    pollMs: state.pollMs,
    wakeSenders: state.wakeSenders,
    sessionId: state.sessionId,
    received: state.received,
    woken: state.woken,
    wakeAttempts: state.wakeAttempts,
    wakeErrors: state.wakeErrors,
    lastWakeAt: state.lastWakeAt,
    buffered: state.messages.length,
    baseline: state.baseline,
    inboxDir: state.inboxDir,
    lastError: state.lastError,
    startedAt: state.startedAt,
  }
}

function out(render) {
  return { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: render(v) }] }
}

export function apply(ctx, config) {
  const cfg = config ?? {}
  state.appName = typeof cfg.appName === 'string' ? cfg.appName : 'QQ'
  state.pollMs = Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : 1000
  state.wakeSenders = Array.isArray(cfg.wakeSenders) && cfg.wakeSenders.length > 0 ? cfg.wakeSenders.map(String) : ['我的手机']
  state.inboxDir = ensureInbox()
  const terse = cfg.terse !== false
  const describe = (key) => (terse ? DESCRIPTIONS.terse : DESCRIPTIONS.full)[key]

  const tools = [
    {
      name: 'qq_start',
      description: describe('qq_start'),
      parameters: {
        poll_ms: { type: 'integer', description: 'Polling interval in milliseconds (default 1000).' },
        app_name: { type: 'string', description: 'Notification app name to watch (default QQ).' },
        wake_senders: { type: 'json', description: 'Array of sender names that wake the session (default ["我的手机"]).' },
      },
      output: out((v) => `QQ watcher ${v.running ? `running (pid ${v.pid})` : 'NOT running'}; app "${v.appName}" every ${v.pollMs} ms; wake senders: ${(v.wakeSenders ?? []).join(', ')}; inbox: ${v.inboxDir}`),
      async execute(args, exec) {
        if (args.poll_ms) state.pollMs = Math.max(LIMITS.pollMin, Math.min(LIMITS.pollMax, Number(args.poll_ms)))
        if (args.app_name) state.appName = String(args.app_name)
        if (Array.isArray(args.wake_senders) && args.wake_senders.length > 0) state.wakeSenders = args.wake_senders.map(String)

        bindAgent(exec)
        state.restarts = 0
        spawnWatcher(ctx)
        return {
          ok: true,
          running: state.child !== null,
          pid: state.pid,
          appName: state.appName,
          pollMs: state.pollMs,
          wakeSenders: state.wakeSenders,
          inboxDir: state.inboxDir,
        }
      },
    },
    {
      name: 'qq_status',
      description: describe('qq_status'),
      parameters: {},
      output: out((v) => {
        const lines = [
          `running: ${v.running}${v.pid ? ` (pid ${v.pid})` : ''}`,
          `messages: ${v.received} received, ${v.woken} woke this session, ${v.buffered} buffered`,
          `wake: ${v.wakeAttempts ?? 0} attempt(s), ${v.wakeErrors ?? 0} failed${v.lastWakeAt ? `, last ${new Date(v.lastWakeAt).toLocaleTimeString('zh-CN')}` : ''}`,
          `inbox: ${v.inboxDir}`,
          `wake senders: ${(v.wakeSenders ?? []).join(', ')}`,
        ]
        if (v.baseline) lines.push(`baseline: ${v.baseline.count} existing notifications skipped (replay=${v.baseline.replay})`)
        if (v.lastError) lines.push(`last error: ${v.lastError}`)
        return lines.join('\n')
      }),
      async execute(_args, exec) {
        bindAgent(exec)
        return { ok: true, ...status() }
      },
    },
    {
      name: 'qq_inbox',
      description: describe('qq_inbox'),
      parameters: {
        limit: { type: 'integer', description: 'How many of the newest messages to return (default 20).' },
        sender: { type: 'string', description: 'Only messages from this sender (exact match).' },
        consume: { type: 'boolean', description: 'Clear the in-memory buffer after reading.' },
      },
      output: out((v) => {
        if (v.count === 0) return `No messages buffered (${v.total} received in total). Files: ${v.inboxDir}`
        const lines = v.messages.map((m) => `[${new Date(m.at).toLocaleTimeString('zh-CN')}] ${m.sender}: ${m.body}`)
        return `${v.count} message(s), oldest first:\n${lines.join('\n')}`
      }),
      async execute(args, exec) {
        bindAgent(exec)
        const limit = Math.max(1, Math.min(200, Number(args.limit ?? 20)))
        let rows = state.messages
        if (args.sender) rows = rows.filter((m) => m.sender === args.sender)
        const picked = rows.slice(-limit)
        if (args.consume === true) state.messages = []
        return { ok: true, count: picked.length, total: state.received, messages: picked, inboxDir: state.inboxDir }
      },
    },
    {
      name: 'qq_stop',
      description: describe('qq_stop'),
      parameters: {},
      output: out((v) => `QQ watcher stopped. ${v.received} messages received, ${v.woken} woke the session; files kept in ${v.inboxDir}`),
      async execute() {
        state.startedAt = null
        try {
          state.child?.kill()
        } catch {
          /* already gone */
        }
        state.child = null
        state.pid = null
        return { ok: true, received: state.received, woken: state.woken, inboxDir: state.inboxDir }
      },
    },
    {
      name: 'qq_reply',
      description: describe('qq_reply'),
      parameters: {
        text: { type: 'string', description: '回复正文（纯文本，支持中文/emoji）。probe=true 时可省略。' },
        subject: { type: 'string', description: '邮件主题；默认 [DSH] + 时间。' },
        probe: { type: 'boolean', description: '只登录 SMTP 并回报服务器能力，不发信。' },
      },
      output: out((v) =>
        v.probe
          ? `SMTP 登录成功（${v.host}:${v.port}），能力：${(v.caps ?? []).join(' / ')}；收件人 ${v.to}`
          : `已通过 QQ 邮箱发给 ${v.to}（${v.bytes} 字节）：${v.accepted}`,
      ),
      async execute(args) {
        const cfg = readMailConfig()
        if (cfg.missing) {
          throw new Error(
            `还没有邮件配置：${cfg.file}\n`
              + '去 QQ 邮箱 → 设置 → 账户 → 开启「SMTP 服务」→ 生成授权码，然后把 user（你的 QQ 邮箱地址）、authCode 填进那个文件；to 可省略（默认发给自己）。',
          )
        }
        if (cfg.error) throw new Error(`${cfg.file}：${cfg.error}`)

        if (args.probe === true) {
          const probe = await connect({ host: cfg.host, port: cfg.port, user: cfg.user, authCode: cfg.authCode })
          probe.session.close()
          return { ok: true, probe: true, host: cfg.host, port: cfg.port, to: cfg.to, caps: probe.caps }
        }

        const text = String(args.text ?? '')
        if (!text.trim()) throw new Error('text 不能为空（或用 probe:true 只测登录）')
        const subject = String(args.subject ?? `[DSH] ${new Date().toLocaleString('zh-CN')}`)
        const sent = await sendText({
          host: cfg.host,
          port: cfg.port,
          user: cfg.user,
          authCode: cfg.authCode,
          to: cfg.to,
          subject,
          text,
        })
        return { ok: true, to: cfg.to, subject, bytes: sent.bytes, accepted: sent.accepted }
      },
    },
  ]

  for (const definition of tools) {
    ctx.effect(() => ctx.tools.register(definition))
  }

  // 宿主关闭时别留下孤儿 PowerShell
  ctx.effect(() => () => {
    state.startedAt = null
    try {
      state.child?.kill()
    } catch {
      /* ignore */
    }
    state.child = null
    state.pid = null
  })
}
