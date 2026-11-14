/**
 * @dsh-external/dsh-no-hardcode —— 工程规范 + 反硬编码
 *
 * 痛点：吃了太多硬编码与工程不规范的亏（写死绝对路径、魔法数、复制粘贴常量、吞异常）。
 *
 * 三层防线：
 *  1) 工程纪律注入（agent/pre-step，每轮第 1 步）：把 7 条硬规矩塞进当轮上下文。
 *  2) 硬编码门禁（tools/pre-execute）：write/edit 里**新引入**的绝对路径 → 直接拒绝，
 *     理由里给出行号与改法。只拦"新增"，不动存量（存量文件照改不误，避免历史包袱锁死你）。
 *  3) 扫描工具 hardcode_scan：存量体检 —— 绝对路径 / TODO / 超长文件 / 反复出现的字面量。
 *
 * 白名单（默认都允许，硬编码本来就在这些文件里合法）：
 *  · 文档 .md/.txt   · 配置 .json/.yml/.yaml/.toml/.ini/.cfg/.env
 *  · 行内注明 hardcode-ok 的行   · 正则命中 config.allowRegex 的片段
 *
 * 配置：{ enabled, mode: 'deny'|'warn', onlyNew: true, maxOffenders: 3, allowRegex, scanRoot }
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

export const name = '@dsh-external/dsh-no-hardcode'
export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  mode: 'deny',
  onlyNew: true,
  maxOffenders: 3,
  allowRegex: '',
  scanRoot: '',
  maxScanFiles: 400,
  maxFileBytes: 512 * 1024,
}

/** 代码文件才门禁；文档/配置放行。 */
const CODE_EXT = new Set(['.cs', '.csproj', '.gd', '.py', '.ps1', '.psm1', '.bat', '.cmd', '.sh', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.java', '.kt', '.rs', '.go', '.rb', '.php', '.lua', '.cpp', '.cc', '.h', '.hpp', '.sql', '.gradle'])
const SKIP_DIR = new Set(['node_modules', '.git', 'build', 'dist', 'out', '.gradle', 'bin', 'obj', 'neoForm', '.godot', '__pycache__', '.venv', 'venv', 'target', '.cache'])

/** 绝对路径 / UNC 路径。 */
const ABSOLUTE = /(?:[A-Za-z]:[\\/][^\s"'`)\]}>，。；、]*|\\\\[^\s\\/]+\\[^\s"'`)\]}>，。；、]*|\/(?:Users|home|mnt|opt|srv|var\/lib)\/[^\s"'`)\]}>，。；、]*)/g

const RULES = [
  '【工程纪律｜dsh-no-hardcode】以下是硬规矩，本轮的每一处改动都要过一遍：',
  '1. 不写死：路径 / 端口 / 密钥 / URL / 主机名 / 版本号 一律外置到配置（config 文件、环境变量、常量模块），代码只引用符号。',
  '2. 单一来源：同一个常量或映射只定义一次；发现第二处副本就抽出来，别复制粘贴。',
  '3. 不要魔法数：≥3 位的数字、超时、阈值 → 具名常量，并注明来源或理由。',
  '4. 边界要显式：该抛的异常抛、该记的日志记，禁止静默吞掉（empty catch / except: pass）。',
  '5. 改动最小且集中：只碰该碰的地方，不顺手重构、不顺手改格式。',
  '6. 先读再改：改文件前先读它；不确定就查，别凭记忆写。',
  '7. 收尾要验证：跑一次能证明它真的工作的命令或测试，并把结果如实告诉用户（失败就说失败）。',
  '（确实必须写死时：在**该行行内**加注释 hardcode-ok 并写明理由。）',
].join('\n')

// ── 宿主内取 createUserMessage / defineTool ─────────────────────────────────────
function candidateRoots() {
  const roots = new Set()
  const add = (base) => {
    if (base) roots.add(join(base, 'resources', 'harness', 'node_modules'))
    if (base) roots.add(join(base, 'harness', 'node_modules'))
    if (base) roots.add(join(base, 'node_modules'))
  }
  add(process.cwd())
  let dir = dirname(process.execPath)
  for (let i = 0; i < 6 && dir && dir !== dirname(dir); i++) { add(dir); dir = dirname(dir) }
  // Packaged desktop build: the harness packages live inside resources/app.asar, which no
  // path probe can see. Electron answers existsSync()/import for asar-internal paths, so the
  // same '/node_modules' candidate succeeds there and is skipped everywhere else.
  // hardcode-ok: Electron runtime anchor (process.resourcesPath) plus the documented
  // profile/HOME layout; no lighter symbol exists for "the running harness's install root".
  if (typeof process.resourcesPath === 'string') add(process.resourcesPath)
  if (process.env.DSH_HOME) add(join(process.env.DSH_HOME, 'profiles'))
  add(process.cwd())
  if (process.env.DSH_CHECKOUT) add(process.env.DSH_CHECKOUT)
  return [...roots]
}

const cache = { llm: undefined, tools: undefined }
async function importHarness(pkg, key) {
  if (cache[key] !== undefined) return cache[key]
  for (const root of candidateRoots()) {
    const entry = join(root, pkg, 'lib', 'index.js')
    if (!existsSync(entry)) continue
    try { cache[key] = await import(pathToFileURL(entry).href); return cache[key] } catch { /* 继续找 */ }
  }
  cache[key] = null
  return null
}

async function userMessage(text, kind, form) {
  const llm = await importHarness('@deepseek-ai/dsh-llm', 'llm')
  const content = [{ type: 'text', text }]
  const source = { kind, form, sections: [{ name: kind, text }] }
  if (llm && typeof llm.createUserMessage === 'function') { try { return llm.createUserMessage({ content, source }) } catch { /* 退化 */ } }
  return { id: randomUUID(), role: 'user', content, source }
}

// ── 硬编码检测 ───────────────────────────────────────────────────────────────────
function scanHardcodes(content, options = {}) {
  const hits = []
  const lines = String(content ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.includes('hardcode-ok')) continue
    ABSOLUTE.lastIndex = 0
    let match
    while ((match = ABSOLUTE.exec(line)) !== null) {
      const snippet = match[0]
      if (options.allowRegex) {
        try { if (new RegExp(options.allowRegex).test(snippet)) continue } catch { /* 非法正则忽略 */ }
      }
      hits.push({ line: i + 1, snippet })
    }
  }
  return hits
}

function editablePath(exec) {
  const args = exec?.arguments
  if (!args || typeof args !== 'object') return undefined
  const path = args.file_path ?? args.filePath ?? args.path
  return typeof path === 'string' ? path : undefined
}

function editableText(exec) {
  const args = exec?.arguments
  if (!args || typeof args !== 'object') return ''
  const parts = []
  if (typeof args.content === 'string') parts.push(args.content)
  if (typeof args.new_string === 'string') parts.push(args.new_string)
  if (typeof args.newString === 'string') parts.push(args.newString)
  if (Array.isArray(args.edits)) for (const e of args.edits) if (typeof e?.new_string === 'string') parts.push(e.new_string)
  return parts.join('\n')
}

function lintEdit(exec, config) {
  const filePath = editablePath(exec)
  const text = editableText(exec)
  if (filePath === undefined || text.length === 0) return undefined
  if (!CODE_EXT.has(extname(filePath).toLowerCase())) return undefined
  let hits = scanHardcodes(text, { allowRegex: config.allowRegex })
  if (hits.length === 0) return undefined
  if (config.onlyNew) {
    // 存量文件里已经写死的路径不算新增，放过（避免历史包袱把正常改动全锁死）
    try {
      const before = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
      if (before.length > 0) hits = hits.filter((h) => !before.includes(h.snippet))
    } catch { /* 读不到就按新增处理 */ }
  }
  return hits.length > 0 ? { filePath, hits } : undefined
}

// ── 扫描器 ───────────────────────────────────────────────────────────────────────
function walkFiles(root, config) {
  const files = []
  const stack = [root]
  while (stack.length > 0 && files.length < config.maxScanFiles) {
    const dir = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { if (!SKIP_DIR.has(entry.name)) stack.push(full); continue }
      if (!entry.isFile()) continue
      if (!CODE_EXT.has(extname(entry.name).toLowerCase())) continue
      files.push(full)
      if (files.length >= config.maxScanFiles) break
    }
  }
  return files
}

function scanReport(root, config) {
  const files = walkFiles(root, config)
  const perFile = []
  const literalCount = new Map()
  let totalHits = 0
  for (const file of files) {
    let text = ''
    try {
      if (statSync(file).size > config.maxFileBytes) continue
      text = readFileSync(file, 'utf8')
    } catch { continue }
    const hits = scanHardcodes(text)
    totalHits += hits.length
    const lines = text.split(/\r?\n/).length
    const todos = (text.match(/TODO|FIXME|XXX|HACK/g) ?? []).length
    if (hits.length > 0 || todos > 0 || lines > 600) perFile.push({ file, hits: hits.length, todos, lines, sample: hits.slice(0, 3) })
    for (const m of text.matchAll(/["'`]([^"'`\n]{12,60})["'`]/g)) {
      const value = m[1].trim()
      if (!/[\\/]/.test(value) && !/\s/.test(value) && !/^https?:/.test(value)) literalCount.set(value, (literalCount.get(value) ?? 0) + 1)
    }
  }
  const repeated = [...literalCount.entries()].filter(([, n]) => n >= 5).sort((a, b) => b[1] - a[1]).slice(0, 10)
  const out = []
  out.push(`# 硬编码体检：${root}`)
  out.push(`扫描 ${files.length} 个代码文件，命中绝对路径 ${totalHits} 处，可疑文件 ${perFile.length} 个。`)
  const top = perFile.sort((a, b) => (b.hits - a.hits) || (b.lines - a.lines)).slice(0, 15)
  if (top.length > 0) {
    out.push('\n## 按文件（绝对路径数 / TODO / 行数）')
    for (const row of top) {
      out.push(`- \`${relative(root, row.file)}\` — 硬编码 ${row.hits} · TODO ${row.todos} · ${row.lines} 行`)
      for (const s of row.sample) out.push(`    · L${s.line}: ${s.snippet.slice(0, 120)}`)
    }
  }
  if (repeated.length > 0) {
    out.push('\n## 反复出现的字面量（≥5 次，疑似该抽常量）')
    for (const [value, n] of repeated) out.push(`- ×${n} \`${value.slice(0, 80)}\``)
  }
  out.push('\n建议顺序：先挑硬编码最多的 3 个文件，把路径外置到配置，再抽重复字面量。')
  return out.join('\n')
}

// ── 插件主体 ─────────────────────────────────────────────────────────────────────
export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  if (config.enabled === false) return

  const log = (level, message) => {
    try {
      const logger = ctx.logger
      if (logger && typeof logger[level] === 'function') logger[level]('[dsh-no-hardcode] ' + message)
    } catch { /* ignore */ }
  }

  const sessionKey = (agent) => {
    try { return agent?.session?.header?.id ?? 'unknown' } catch { return 'unknown' }
  }
  /** warn 模式下暂存的告警，下一轮开头告诉模型。 */
  const pendingNotes = new Map()

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    try {
      if (decision.kind === 'reject' || signal?.aborted) return decision
      if (step !== 1) return decision
      const extra = pendingNotes.get(sessionKey(agent)) ?? []
      pendingNotes.delete(sessionKey(agent))
      const text = extra.length > 0 ? RULES + '\n\n' + extra.join('\n\n') : RULES
      const message = await userMessage(text, name, 'instructions')
      return { ...decision, messages: [...decision.messages, message] }
    } catch (error) {
      log('warn', 'pre-step 注入失败（已放行）：' + String(error && error.message ? error.message : error))
      return decision
    }
  }, { prepend: true })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'allow') return decision
      if (exec?.name !== 'write' && exec?.name !== 'edit' && exec?.name !== 'apply_patch') return decision
      const found = lintEdit(exec, config)
      if (found === undefined) return decision
      const lines = found.hits.slice(0, config.maxOffenders).map((h) => `L${h.line}: ${h.snippet}`).join('\n')
      const more = found.hits.length > config.maxOffenders ? `\n…另有 ${found.hits.length - config.maxOffenders} 处` : ''
      const advice = [
        `dsh-no-hardcode：这次改动在 ${found.filePath} 里**新增**了 ${found.hits.length} 处硬编码绝对路径：`,
        lines + more,
        '',
        '改法（任选其一）：',
        '· 抽到配置/常量模块，代码里只引用符号；',
        '· 用相对路径 / 环境变量 / 工作区根锚点（process.cwd()、$PSScriptRoot、__dirname 等）；',
        '· 确实必须写死：在该行行内加注释 hardcode-ok 并写明理由。',
      ].join('\n')
      if (config.mode === 'warn') {
        const key = sessionKey(exec.agent)
        pendingNotes.set(key, [...(pendingNotes.get(key) ?? []), '【上一处改动告警】\n' + advice])
        return decision
      }
      return { kind: 'deny', reason: advice }
    } catch (error) {
      log('warn', 'pre-execute 守卫异常（已放行）：' + String(error && error.message ? error.message : error))
      return decision
    }
  })

  // hardcode_scan 工具（宿主 dsh-tools 可用时注册；失败不影响门禁）
  void (async () => {
    const tools = await importHarness('@deepseek-ai/dsh-tools', 'tools')
    if (!tools || typeof tools.defineTool !== 'function') {
      log('warn', '未取到 dsh-tools.defineTool，hardcode_scan 工具未注册（门禁不受影响）')
      return
    }
    try {
      ctx.effect(() => ctx.tools.register(tools.defineTool({
        name: 'hardcode_scan',
        description: '体检存量代码的硬编码与工程债：绝对路径 / TODO / 超长文件 / 反复字面量',
        parameters: {
          path: { type: 'string', description: '要扫描的目录（默认当前会话工作区）' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args, exec) {
          const root = (args && args.path) || config.scanRoot || exec?.agent?.session?.header?.cwd || process.cwd()
          return scanReport(root, config)
        },
      })), name + ': hardcode_scan')
    } catch (error) {
      log('warn', 'hardcode_scan 注册失败：' + String(error && error.message ? error.message : error))
    }
  })()
}
