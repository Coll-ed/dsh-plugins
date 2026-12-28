/**
 * 极简 SMTP 客户端（零依赖，node:tls）。
 *
 * 为什么不用 PowerShell 的 Send-MailMessage：它只做 STARTTLS，而 QQ 邮箱的 465 是
 * **隐式 TLS**（实测 EHLO 能力表里没有 STARTTLS）。走 587 又要多一轮握手，还带着
 * cmdlet 已弃用的告警。这里直接 465 + AUTH LOGIN，实测能力：SMTPUTF8 / 8BITMIME。
 *
 * 只做一件事：把一段 UTF-8 文本作为邮件正文发给自己。不读邮件、不解析 MIME。
 */
import tls from 'node:tls'

const CRLF = '\r\n'

/** RFC 2047 编码非 ASCII 头部字段。 */
function encodeHeader(value) {
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

/** base64 正文按 76 列折行，避免行太长被拒。 */
function base64Body(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64')
  return b64.replace(/(.{76})/g, `$1${CRLF}`)
}

class SmtpSession {
  constructor(socket, { host, port }) {
    this.socket = socket
    this.host = host
    this.port = port
    this.buffer = ''
    this.waiters = []
    this.closed = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      this.buffer += chunk
      this.#drain()
    })
    socket.on('error', (error) => this.#fail(error))
    socket.on('close', () => this.#fail(new Error('连接被服务器关闭')))
  }

  #fail(error) {
    if (this.closed) return
    this.closed = true
    const waiters = this.waiters.splice(0)
    for (const w of waiters) w.reject(error)
  }

  #drain() {
    // 一条响应结束于 "<3 位数字><空格>"；多行响应用 "<3 位数字>-" 续行
    while (this.waiters.length > 0) {
      const match = this.buffer.match(/^(?:\d{3}-[^\r\n]*\r\n)*\d{3} [^\r\n]*(?:\r\n)?$/)
      if (!match) return
      const reply = this.buffer.slice(0, match[0].length)
      this.buffer = this.buffer.slice(match[0].length)
      const waiter = this.waiters.shift()
      const code = Number(reply.slice(0, 3))
      if (code >= 400) waiter.reject(new Error(`SMTP ${code}: ${reply.trim().split(CRLF).pop()}`))
      else waiter.resolve(reply)
    }
  }

  read(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== wrapped.resolve)
        reject(new Error('SMTP 等待响应超时'))
      }, timeoutMs)
      const wrapped = {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      }
      this.waiters.push(wrapped)
      this.#drain()
    })
  }

  async cmd(line, timeoutMs) {
    this.socket.write(line + CRLF)
    return this.read(timeoutMs)
  }

  close() {
    if (this.closed) return
    try {
      this.socket.write('QUIT' + CRLF)
    } catch {
      /* 已经断了 */
    }
    try {
      this.socket.end()
    } catch {
      /* ignore */
    }
    this.closed = true
  }
}

/**
 * 连接并（可选）登录。
 * @param {{host: string, port: number, user?: string, authCode?: string, timeoutMs?: number}} opts
 */
export async function connect(opts) {
  const { host = 'smtp.qq.com', port = 465, timeoutMs = 20000 } = opts
  const socket = tls.connect({ host, port, servername: host, timeout: timeoutMs })
  await new Promise((resolve, reject) => {
    socket.once('secureConnect', resolve)
    socket.once('error', reject)
    socket.once('timeout', () => reject(new Error(`连接 ${host}:${port} 超时`)))
  })
  const session = new SmtpSession(socket, { host, port })
  const banner = await session.read(timeoutMs)

  const ehlo = await session.cmd('EHLO dsh-qq.local', timeoutMs)
  const caps = ehlo.split(CRLF).map((l) => l.replace(/^\d{3}[- ]/, '').trim())
  const authOk = caps.some((c) => /^AUTH/i.test(c) && /LOGIN|PLAIN/i.test(c))

  if (opts.user && opts.authCode) {
    if (!authOk) throw new Error('服务器没有提供 AUTH LOGIN/PLAIN')
    await session.cmd('AUTH LOGIN', timeoutMs)
    await session.cmd(Buffer.from(opts.user, 'utf8').toString('base64'), timeoutMs)
    const logged = await session.cmd(Buffer.from(opts.authCode, 'utf8').toString('base64'), timeoutMs)
    if (!/^235/.test(logged)) throw new Error('登录失败：' + logged.trim())
  }

  return { session, banner, caps, authOk }
}

/**
 * 发一封纯文本邮件。
 * @param {{host?: string, port?: number, user: string, authCode: string, to: string,
 *          subject: string, text: string, timeoutMs?: number}} opts
 */
export async function sendText(opts) {
  const { user, authCode, to, subject, text } = opts
  const { session } = await connect({ ...opts, user, authCode })
  try {
    await session.cmd(`MAIL FROM:<${user}>`, opts.timeoutMs)
    await session.cmd(`RCPT TO:<${to}>`, opts.timeoutMs)
    await session.cmd('DATA', opts.timeoutMs)

    const headers = [
      `From: ${encodeHeader('DSH 遥控')} <${user}>`,
      `To: <${to}>`,
      `Subject: ${encodeHeader(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ].join(CRLF)

    const payload = `${headers}${CRLF}${CRLF}${base64Body(text)}${CRLF}.${CRLF}`
    const accepted = await session.cmd(payload, opts.timeoutMs ?? 30000)
    session.close()
    return { accepted: accepted.trim(), bytes: Buffer.byteLength(text, 'utf8') }
  } finally {
    session.close()
  }
}
