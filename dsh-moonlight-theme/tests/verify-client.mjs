/**
 * 离线自检 dsh-moonlight-theme 的浏览器端产物。
 *
 * 桩一个最小 DOM 与 __ModuleLoader__，真跑 client.js，断言：
 *  1. 工厂注册的 id 正确；
 *  2. apply 后 <style> 被挂上，且内容含全部 11 个 token；
 *  3. 重复 apply 不会重复挂载（幂等）；
 *  4. dispose 能卸掉；
 *  5. 选择器优先级高于官方（含 :root 前缀）；
 *  6. 【防回归】产物内不得出现 import/export —— 它会被拼进非 module 的 combo 脚本，
 *     出现 ESM 语法会让整个 web boot 失败（曾因此炸过一次）；
 *  7. 【防漂移】产物内联的 token 必须与 palette.js 完全一致。
 *
 * 用法：node verify-client.mjs [改版色值参照 json]
 */
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MOONLIGHT_TOKENS } from '../palette.js'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(here, '..', 'client.js')
const clientSource = readFileSync(CLIENT_PATH, 'utf8')

const collected = { style: null }

/** 极简 <style> 元素桩。 */
class FakeStyle {
  constructor() {
    this.id = ''
    this.textContent = ''
    this.removed = false
  }
  remove() { this.removed = true; if (collected.style === this) collected.style = null }
}

globalThis.document = {
  head: {
    children: [],
    appendChild(node) { this.children.push(node); collected.style = node },
  },
  getElementById(id) {
    return collected.style !== null && collected.style.id === id && !collected.style.removed ? collected.style : null
  },
  createElement(tag) {
    if (tag !== 'style') throw new Error(`意外创建了 <${tag}>`)
    return new FakeStyle()
  },
}

let registration = null
globalThis.window = {
  __ModuleLoader__: {
    load(entry) { registration = entry },
  },
}

await import('../client.js')

const results = []
const check = (label, pass, detail) => { results.push({ label, pass, detail }) }

check('工厂已注册', registration !== null && typeof registration.factory === 'function')
check('注册 id 正确', registration?.id === '@dsh-external/dsh-moonlight-theme', registration?.id)

const mod = registration.factory()
check('工厂返回 { inject, apply, dispose }', Array.isArray(mod.inject) && typeof mod.apply === 'function' && typeof mod.dispose === 'function')

mod.apply()
const style = collected.style
check('apply 后挂上 <style>', style !== null && style.id === 'dsh-moonlight-theme')

const css = style?.textContent ?? ''
/** 期望值直接取自 palette.js（单一来源），而不是在测试里再抄一遍。 */
const expected = { ...MOONLIGHT_TOKENS }
const missing = Object.entries(expected).filter(([token, value]) => !css.includes(`${token}:${value}`))
check(`CSS 含全部 ${Object.keys(expected).length} 个 token`, missing.length === 0,
  missing.length === 0 ? '' : `缺: ${missing.map(([t]) => t).join(', ')}`)

check('选择器优先级更高（:root 前缀）', css.includes(':root body[data-ds-dark-theme]'))
check('覆盖首帧底色变量 --dsh-boot-bg', css.includes('--dsh-boot-bg:#111731'))
check('声明 color-scheme:dark 保持原生控件一致', css.includes('color-scheme:dark'))

// 【防回归】产物会被拼进非 module 的 combo 脚本：任何 import/export 都会让 web boot 失败。
// 先剥掉注释与字符串字面量，避免注释里的 "import" 字样造成误报。
function stripCommentsAndStrings(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const two = source.slice(i, i + 2)
    if (two === '/*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      continue
    }
    if (two === '//') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? source.length : end
      continue
    }
    const ch = source[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      i += 1
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === quote) { i += 1; break }
        i += 1
      }
      out += quote + quote
      continue
    }
    out += ch
    i += 1
  }
  return out
}
const codeOnly = stripCommentsAndStrings(clientSource)
const esmSyntax = /(?:^|[\s;{}()])(import|export)\s/m.exec(codeOnly)
check('产物内无 import/export（combo 脚本非 module）', esmSyntax === null,
  esmSyntax === null ? '' : `发现 ${esmSyntax[1]} @ 代码偏移 ${esmSyntax.index}`)
check('产物无顶层 await', !/^\s*await\s/m.test(codeOnly))

// 【防漂移】产物内联的 token 必须与 palette.js 逐一相同。
const inlined = {}
for (const m of clientSource.matchAll(/'(--dsw-[a-z0-9-]+)':\s*'([^']+)'/g)) inlined[m[1]] = m[2]
const drift = Object.entries(expected).filter(([token, value]) => inlined[token] !== value)
const extra = Object.keys(inlined).filter((token) => !(token in expected))
check('产物内联 token 与 palette.js 一致', drift.length === 0 && extra.length === 0,
  drift.length === 0 && extra.length === 0
    ? `${Object.keys(expected).length} 个全一致`
    : `不一致 ${drift.length} 个${extra.length ? `，多余 ${extra.join(',')}` : ''}`)
check('产物内联 token 数量正确', Object.keys(inlined).length === Object.keys(expected).length,
  `inlined=${Object.keys(inlined).length} palette=${Object.keys(expected).length}`)

mod.apply()
check('重复 apply 幂等（未重复挂载）', document.head.children.length === 1, `head.children=${document.head.children.length}`)

mod.dispose()
check('dispose 后样式已移除', collected.style === null && document.getElementById('dsh-moonlight-theme') === null)

console.log('--- 自检结果 ---')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)

// 顺带把生成的 CSS 打出来，便于人工核对
console.log('\n--- 生成的 CSS ---')
console.log(css)

// 可选：与本仓库抽出的改版原始色值逐字段比对。
// 参照文件按脚本自身位置解析（不依赖当前工作目录），缺失就跳过比对——
// 这样本测试在装配后的 profile 目录里也能独立跑。
const referenceArg = process.argv[2]
const referencePath = referenceArg ?? join(import.meta.dirname, '_reference', 'fork-themes.json')
let mismatched = []
if (existsSync(referencePath)) {
  const paletteSeed = JSON.parse(readFileSync(referencePath, 'utf8'))
  const forkMoonlight = paletteSeed.themes.find((t) => t.id === 'moonlight')
  mismatched = Object.entries(forkMoonlight.tokens).filter(([token, value]) => expected[token] !== value)
  check('与改版原值逐字段一致', mismatched.length === 0,
    mismatched.length === 0 ? '' : mismatched.map(([t, v]) => `${t}: 改版=${v} 我们=${expected[t]}`).join(' | '))
  console.log(`\n与改版色值比对（${referencePath}）：${mismatched.length === 0 ? `${Object.keys(expected).length}/${Object.keys(expected).length} 完全一致` : mismatched.length + ' 处不一致'}`)
} else {
  console.log(`\n跳过改版色值比对：未找到参照文件 ${referencePath}`)
}

process.exit(failed === 0 && mismatched.length === 0 ? 0 : 1)
