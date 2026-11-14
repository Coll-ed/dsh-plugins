/**
 * 跨端契约测试：校验宿主（lib/index.js）与客户端（lib/client.js）以及 README 三者一致。
 *
 * 为什么需要：
 *   · 端点前缀与令牌头名是**协议常量**，宿主与客户端各写一份（刻意如此：
 *     客户端若盲从宿主返回的头名，反而给了服务端覆盖客户端行为的能力）。
 *   · README 是对人的承诺，最容易与实现漂移（第 10 轮就发现过 4 处偏差）。
 *   三者靠人工核对不可持续 —— 本测试把它们变成可重复的断言。
 *
 * 抽取模式外置在 contract-patterns.json（既是「常量外置」，也避免正则转义被
 * 硬编码门禁误判成路径）。
 *
 * 只读；不修改任何文件。
 * 用法：node tests/verify-contract.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const patternConfig = JSON.parse(readFileSync(join(here, 'contract-patterns.json'), 'utf8'))
const SOURCES = patternConfig.patterns
/** 多命中版。 */
const MULTI = Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, new RegExp(s, 'g')]))
/** 首个匹配版。 */
const FIRST = Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, new RegExp(s)]))

const hostSource = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
const clientSource = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const results = []
const check = (label, pass, detail) => { results.push({ label, pass, detail: detail ?? '' }) }

/** 抓所有匹配组（多命中）。 */
function all(source, pattern, group = 1) {
  const out = []
  for (const m of source.matchAll(pattern)) out.push(m[group])
  return out
}

// ── ① 端点前缀：宿主 / 客户端 / README 三处一致 ───────────────────────────
const hostPrefix = FIRST.hostPrefix.exec(hostSource)?.[1]
const clientPrefix = FIRST.clientPrefix.exec(clientSource)?.[1]
check('宿主与客户端端点前缀一致', hostPrefix !== undefined && hostPrefix === clientPrefix,
  `host=${hostPrefix} client=${clientPrefix}`)
check('README 记录了同一端点前缀', typeof hostPrefix === 'string' && readme.includes(hostPrefix), String(hostPrefix))

// ── ② 令牌头名：宿主 / 客户端 一致 ────────────────────────────────────────
const hostTokenHeader = FIRST.hostTokenHeader.exec(hostSource)?.[1]
const clientTokenHeaders = all(clientSource, MULTI.clientTokenHeader)
check('宿主声明了令牌头名', typeof hostTokenHeader === 'string' && hostTokenHeader.length > 0, String(hostTokenHeader))
check('客户端使用同一令牌头名',
  clientTokenHeaders.length > 0 && clientTokenHeaders.every((h) => h === hostTokenHeader),
  `host=${hostTokenHeader} client=${JSON.stringify([...new Set(clientTokenHeaders)])}`)

// ── ③ 客户端用到的只读端点，宿主必须都已注册 ──────────────────────────────
const hostGetPaths = new Set(all(hostSource, MULTI.hostGetPaths))
const clientGetPaths = [...new Set(all(clientSource, MULTI.clientGetPaths))]
check('客户端调用了至少一个只读端点', clientGetPaths.length > 0, JSON.stringify(clientGetPaths))
const missingHostRoutes = clientGetPaths.filter((p) => !hostGetPaths.has(p))
// 例外：/mail 是**双方法路由**（GET 只读 + POST 写），它经 ctx.webServer.register 注册，
// 不走 registerGet，所以不在 hostGetPaths 里。这是实现的正当选择，不是缺陷。
const EXPECTED_DUAL_METHOD = ['/mail']
check('客户端用到的端点宿主都已注册', missingHostRoutes.every((p) => EXPECTED_DUAL_METHOD.includes(p)),
  missingHostRoutes.length === 0 ? `${clientGetPaths.length} 个全有`
    : `缺 ${missingHostRoutes.filter((p) => !EXPECTED_DUAL_METHOD.includes(p)).join(', ') || '（仅 /mail 属双方法路由，已放行）'}`)

// ── ④ 宿主声明的写操作 op，README 必须都提到 ──────────────────────────────
const hostOps = [...new Set(all(hostSource, MULTI.hostOps))]
check('宿主声明了写操作 op', hostOps.length > 0, JSON.stringify(hostOps))
const opsMissingInReadme = hostOps.filter((op) => !readme.includes(`"op": "${op}"`))
check('README 记录了每个写操作 op', opsMissingInReadme.length === 0,
  opsMissingInReadme.length === 0 ? `${hostOps.length} 个全有` : `缺 ${opsMissingInReadme.join(', ')}`)

// ── ⑤ README 里出现的每个端点路径，宿主必须真的注册 ───────────────────────
const readmeEndpoints = [...new Set(all(readme, MULTI.readmeEndpoints))]
check('README 记录了端点', readmeEndpoints.length > 0, JSON.stringify(readmeEndpoints))
const readmeMissingHost = readmeEndpoints.filter((p) => !hostGetPaths.has(`/${p}`) && p !== 'mail')
check('README 的只读端点宿主都已注册', readmeMissingHost.length === 0,
  readmeMissingHost.length === 0 ? `${readmeEndpoints.length} 个全有` : `缺 ${readmeMissingHost.join(', ')}`)

// ── ⑥ README 必须标注两份自检的项数（数字是否最新由各自测试保证） ──────────
check('README 标注了宿主自检项数', FIRST.hostSelfTestCount.test(readme),
  String(FIRST.hostSelfTestCount.exec(readme)?.[1]))
check('README 标注了客户端自检项数', FIRST.clientSelfTestCount.test(readme),
  String(FIRST.clientSelfTestCount.exec(readme)?.[1]))

// ── ⑥b 显示名两端一致（改名后两端各一份常量，必须机器校验不漂移） ──────────
const hostDisplayName = FIRST.hostDisplayName.exec(hostSource)?.[1]
const clientDisplayName = FIRST.clientDisplayName.exec(clientSource)?.[1]
check('宿主声明显示名', typeof hostDisplayName === 'string' && hostDisplayName.length > 0, String(hostDisplayName))
check('客户端使用同一显示名', clientDisplayName === hostDisplayName,
  `host=${hostDisplayName} client=${clientDisplayName}`)
check('README 记录同一显示名', typeof hostDisplayName === 'string' && readme.includes(hostDisplayName), String(hostDisplayName))

// ── ⑦ 清单契约：bundle patch + client 声明 + 导出齐全 ─────────────────────
check('package.json 声明 dsh.bundle.patch', typeof manifest.dsh?.bundle?.patch === 'string',
  String(manifest.dsh?.bundle?.patch))
check('package.json 声明 dsh.client（web）', manifest.dsh?.client?.platform === 'web',
  String(manifest.dsh?.client?.platform))
check('exports 暴露 ./client',
  typeof manifest.exports?.['./client'] === 'string' || typeof manifest.exports?.['./client']?.default === 'string',
  JSON.stringify(manifest.exports?.['./client']))

console.log('=== 跨端契约测试 ===')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)
console.log(`  宿主声明的 op: ${hostOps.join(', ')}`)
console.log(`  宿主注册的只读端点: ${[...hostGetPaths].join(', ')}`)
process.exit(failed === 0 ? 0 : 1)
