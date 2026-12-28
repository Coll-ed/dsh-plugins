/**
 * dsh-gate 的判定逻辑（纯函数，方便单测）
 *
 * 设计立场：提示词是「建议」，闸门是「约束」。这里只做能被机械判定的三件事，
 * 判断不了的（查证是否充分、总结写好没）不装作能判。
 *
 * 三条闸门：
 *   A. read-before-write —— 改一个已存在且非空的文件前，本会话必须读过它
 *   B. destructive-guard —— 破坏性命令（删/移/清空/git reset --hard）前，目标路径必须验证过
 *   C. here-string-guard —— 不许用 shell here-string / Set-Content 落盘，该用 write 工具
 */

/** 归一化路径：去引号、统一反斜杠、Windows 下转小写。 */
export function normPath(value) {
  if (typeof value !== 'string') return ''
  let s = value.trim().replace(/^["']+|["']+$/g, '')
  s = s.replace(/\//g, '\\').replace(/\\{2,}/g, '\\')
  if (process.platform === 'win32') s = s.toLowerCase()
  return s.replace(/\\$/, '')
}

/** 打开/读取类工具名（认为「已经知道内容」）。 */
export const READ_TOOLS = new Set(['read'])

/** 写入类工具名。 */
export const WRITE_TOOLS = new Set(['write', 'edit'])

/** shell 类工具名。 */
export const SHELL_TOOLS = new Set(['pwsh', 'bash'])

/**
 * A. 改已存在文件前必须先读过。
 *
 * @param {{ toolName: string, filePath?: string, state?: { read?: Set<string>, wrote?: Set<string> },
 *           exists?: boolean, size?: number }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkReadBeforeWrite(input) {
  const { toolName, filePath, state } = input || {}
  if (!WRITE_TOOLS.has(String(toolName))) return { ok: true }
  const key = normPath(filePath)
  if (!key) return { ok: true } // 参数缺失交给工具自己报错
  const read = state?.read instanceof Set ? state.read : new Set(state?.read || [])
  const wrote = state?.wrote instanceof Set ? state.wrote : new Set(state?.wrote || [])
  if (wrote.has(key)) return { ok: true } // 本会话自己写的，内容已知
  if (read.has(key)) return { ok: true }
  if (input.exists !== true) return { ok: true } // 新文件，没什么可毁的
  const size = Number(input.size) || 0
  if (size === 0) return { ok: true } // 空文件，读不出东西
  return {
    ok: false,
    reason:
      `dsh-gate：\`${filePath}\` 已存在（${size} 字节）且本会话没读过。` +
      `先 \`read\` 它、确认要动哪几行再写；要整份替换也先把原内容读出来（否则等于盲改）。`,
  }
}

/** 破坏性命令的动词。命中任一才算“危险”，未命中直接放行。 */
const DESTRUCTIVE_PATTERNS = [
  /\bRemove-Item\b/i,
  /\bClear-Content\b/i,
  /\bMove-Item\b/i,
  /\brmdir\b/i,
  /\brm\s+-[a-z]*[rf]/i,
  /(^|[\s;&|])rm\s+/i,
  /(^|[\s;&|])del\s+/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*[fd]/i,
  /\bFormat-Volume\b/i,
  /\brobocopy\b.*\/MIR\b/i,
]

/** 从命令里抠出「可能的路径」：引号串 + 盘符路径 + 明确 -Path 参数。 */
export function extractPaths(command) {
  const text = String(command || '')
  const out = new Set()
  const push = (raw) => {
    const key = normPath(raw)
    if (key && /[\\/]/.test(key) && key.length > 3) out.add(key)
  }
  for (const m of text.matchAll(/["']([^"']{3,260})["']/g)) push(m[1])
  for (const m of text.matchAll(/(?:^|\s)([A-Za-z]:\\[^\s"'`;|&)]*)/g)) push(m[1])
  for (const m of text.matchAll(/-Path\s+([^\s"'`;|&)]+)/gi)) push(m[1])
  return [...out]
}

/**
 * B. 破坏性命令前，目标路径必须验证过（本会话跑过 Test-Path/Get-Item/Resolve-Path，
 *    或这条命令自己带了 Test-Path 守卫）。
 *
 * @param {{ command?: string, verified?: Set<string> | string[] }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkDestructive(input) {
  const command = String(input?.command || '')
  if (!command.trim()) return { ok: true }
  if (!DESTRUCTIVE_PATTERNS.some((re) => re.test(command))) return { ok: true }
  // 命令自带守卫（if (Test-Path …) / Test-Path 出现在同一条命令里）就认
  if (/\bTest-Path\b/i.test(command)) return { ok: true }
  const paths = extractPaths(command)
  if (paths.length === 0) {
    return {
      ok: false,
      reason:
        'dsh-gate：这是破坏性命令，但命令里没有可核对的路径。' +
        '把目标路径写明确（并先 `Test-Path` 确认），不要对通配/变量直接动手。',
    }
  }
  const verified = input?.verified instanceof Set ? input.verified : new Set(input?.verified || [])
  const unverified = paths.filter((p) => !verified.has(p))
  if (unverified.length === 0) return { ok: true }
  return {
    ok: false,
    reason:
      `dsh-gate：破坏性命令的目标没验证过 → ${unverified.slice(0, 3).join(' , ')}。` +
      '先跑 `Test-Path <那个路径>`（或 `Get-Item`）确认它确实是你要删/移的那个，再执行。',
  }
}

/** C. shell 落盘（here-string / Set-Content / Out-File / 重定向）一律拦下。 */
const WRITE_VIA_SHELL = /(Set-Content|Add-Content|Out-File|\s>>?\s|Tee-Object)/i
const HERE_STRING = /@'[\s\S]*?'@|@"[\s\S]*?"@|<<\-?\s*['"]?[A-Z]+['"]?/i

/**
 * @param {{ command?: string }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkHereString(input) {
  const command = String(input?.command || '')
  if (!command.trim()) return { ok: true }
  if (!HERE_STRING.test(command)) return { ok: true }
  if (!WRITE_VIA_SHELL.test(command)) return { ok: true } // here-string 只喂管道就放行
  return {
    ok: false,
    reason:
      'dsh-gate：不要用 shell 的 here-string / Set-Content 往文件里写内容。' +
      '改用 `write` 工具落盘（中文、反引号、$、引号都不会被 shell 吃掉），shell 只负责执行已有脚本。',
  }
}

/** 会话状态工厂。 */
export function createState() {
  return { read: new Set(), wrote: new Set(), verified: new Set() }
}

/** 从一条 shell 命令里认出“验证过”的路径（Test-Path / Get-Item / Resolve-Path / dir）。 */
export function recordVerifiedFromCommand(state, command) {
  const text = String(command || '')
  if (!/\b(Test-Path|Get-Item|Resolve-Path|Get-ChildItem|dir)\b/i.test(text)) return 0
  let added = 0
  for (const p of extractPaths(text)) {
    if (!state.verified.has(p)) {
      state.verified.add(p)
      added += 1
    }
  }
  return added
}
