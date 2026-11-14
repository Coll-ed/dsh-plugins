/**
 * dsh-harness-wbc 客户端产物的契约自检。
 *
 * 为什么是「结构检查」而不是「渲染检查」：本产物是**浏览器组合脚本**，依赖
 * `require('react')` 与官方 primitives —— Node 里无法真实渲染。2026-10-04 的教训是
 * 「Node 里全绿、浏览器里永不渲染」，所以真正的渲染验证只能在真机做；
 * 这里负责把**能静态判定且踩过坑的契约**全部锁死。
 *
 * 每一条断言都对应一次真实事故或实测纠错。
 * 用法：node tests/verify-client.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'lib', 'client.js')
const results = []
const check = (label, pass, detail) => results.push({ label, pass, detail: detail ?? '' })

check('客户端产物存在', existsSync(clientPath), clientPath)
const source = existsSync(clientPath) ? readFileSync(clientPath, 'utf8') : ''
const lines = source.split('\n').map((line) => line.trim())

// ── ① 2026-09-30 事故：组合脚本含裸 ESM ⇒ 整个 web boot 失败 ──────────────
const bareEsm = lines.filter((l) => l.startsWith('import ') || l.startsWith('export ') || l.startsWith('import{') || l.startsWith('export{'))
check('产物无裸 import/export', bareEsm.length === 0, bareEsm.slice(0, 2).join(' | '))
const topAwait = lines.filter((l) => l.startsWith('await '))
check('产物无顶层 await', topAwait.length === 0, topAwait.slice(0, 2).join(' | '))

// ── ② 官方模块契约：factory 必须接收 require，依赖经 require 取得 ─────────
check('走 __ModuleLoader__.load', source.includes('__ModuleLoader__.load'))
check('factory 接收 require 参数', source.includes('factory: (require)'))
check('经 require 取 React', source.includes("require('react')"))
check('经 require 取官方 primitives', source.includes("require('@deepseek-ai/dsh-client-ui-primitives')"))

// ── ③ 2026-10-04 实测纠错：组件必须是 React 组件，不是 { render: () => DOM } ─
//    当时的症状：register 返回 disposer（看似成功），但渲染器永不调用组件。
check('未使用 DOM 手搓组件形状',
  !source.includes('return { render: function () { return document.createElement'))
check('用 createElement 构造元素', source.includes('createElement'))
check('声明了 React 组件函数', source.includes('function WbcAction()') && source.includes('function Panel()'))

// ── ④ 槽位契约 ────────────────────────────────────────────────────────────
check('注册到 conversation.session.header.actions',
  source.includes('conversation.session.header.actions'))
check('inject 声明 slots', source.includes("['slots']"))
// 触发器的 order 必须大于团队控件的 -20，否则会跑到它左边（用户要求「右侧」）
const orderMatch = /TRIGGER_ORDER\s*=\s*(-?\d+)/.exec(source)
check('触发器 order 为具名常量', orderMatch !== null, orderMatch === null ? '' : orderMatch[1])
check('触发器 order 大于 Agent Teams 的 -20（保证在右侧）',
  orderMatch !== null && Number(orderMatch[1]) > -20, orderMatch === null ? '' : orderMatch[1])

// ── ⑤ 官方视觉组件库实际被使用（用户明确要求对齐官方视觉） ────────────────
for (const name of ['Button', 'Modal', 'StateDot', 'Tag', 'IconUsersOutlineRegular', 'IconRefreshOutlineRegular', 'IconSearchOutlineRegular']) {
  check('使用官方组件 ' + name, source.includes('primitives.' + name))
}
// StateDot 的 props 是 state（不是 tone）—— 读官方实现确认过
check('StateDot 用 state 而非 tone', source.includes('state: FINDING_STATE'))
check('StateDot 取值合法（含 done/warning）',
  source.includes("info: 'done'") && source.includes("warn: 'warning'"))

// ── ⑤b 界面扩展（用户反馈「3 轮信就炸了」）：弹窗必须加宽 + 内容区限高内滚 ──
check('注入面板样式（只注入一次）', source.includes('installStyles') && source.includes('STYLE_ID'))
check('弹窗带加宽类', source.includes("className: 'wbc-modal'") && source.includes('.wbc-modal{width:min(920px,92vw)'))
check('内容区限高内滚（长正文不挤爆）',
  source.includes("contentClassName: 'wbc-content'") && source.includes('.wbc-content{max-height:'))
check('长正文正常换行', source.includes('white-space:pre-wrap') && source.includes('word-break'))

// ── ⑤c 折叠（用户要求：默认折叠）────────────────────────────────────────────
check('使用官方 DisclosureRow 做折叠', source.includes('primitives.DisclosureRow'))
check('折叠默认收起（useState(false)）', source.includes('const [open, setOpen] = react.useState(false)'))
check('区块用 Section 包裹（标题即折叠头）', source.includes('function Section(props)')
  && source.includes("h(Section, { key: 'dt'") && source.includes("h(Section, { key: 'st'"))

// ── ⑤d 信箱管理（用户要求：用户可以管理信箱、删除信件）────────────────────
check('面板拉取信箱数据', source.includes("getJson('/mail')"))
check('有删除信件的方法', source.includes('const deleteLetter') && source.includes("op: 'delete'"))
check('每封信带删除按钮', source.includes("icon: h(primitives.IconTrashOutlineRegular") && source.includes("'删除'"))
check('删除失败显式展示（不静默）', source.includes('删除失败：'))
check('信箱管理区块已加入面板', source.includes('信箱管理（'))

// ── ⑥ 跨端契约：端点前缀与令牌头名必须与宿主一致 ─────────────────────────
check('端点前缀与宿主同值', source.includes("'/dsh-harness-wbc'"))
check('令牌头名与宿主同值', source.includes("'x-wbc-token'"))

console.log('=== 客户端契约自检 ===')
let failed = 0
for (const r of results) {
  if (!r.pass) failed += 1
  console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? '  (' + r.detail + ')' : ''}`)
}
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项`)
console.log('（渲染结果无法在 Node 里验证 —— 必须真机确认，见 README「自检的局限」）')
process.exit(failed === 0 ? 0 : 1)
