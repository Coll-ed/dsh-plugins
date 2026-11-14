/**
 * @dsh-external/dsh-harness-wbc —— 浏览器端（React + 官方 primitives）。
 *
 * ⚠️ 铁律（2026-09-30 事故）：产物**绝不能含 import/export/顶层 await**。
 *    官方形态是 `window.__ModuleLoader__.load({ id, factory: (require) => … })`，
 *    依赖一律经 `require(...)` 取得（见 dsh-client-ui-settings-session-log 等官方产物）。
 *
 * ⚠️ 组件契约（2026-10-04 实测纠错）：`slots.register(options, Component)` 的第二个参数
 *    必须是 **React 组件**。本插件最初返回 `{ render: () => DOM元素 }`，结果
 *    「注册成功但渲染器永远不调用它」——注册返回 disposer 具有极强误导性。
 *
 * 位置：`conversation.session.header.actions`，排在 Agent Teams 控件（order -20）之后，
 *       即「智能体团队」图标的右侧。
 */
window.__ModuleLoader__.load({
  id: '@dsh-external/dsh-harness-wbc',
  factory: (require) => {
    'use strict'

    const react = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    const h = react.createElement

    /**
     * 面向用户的显示名（与宿主 CONSTANTS.displayName 同值，跨端契约）。
     * 符号名（包名/路由/数据目录）保持不变，改名只动这里。
     */
    const DISPLAY_NAME = 'AI信箱'
    /** 面板标题。 */
    const PANEL_TITLE = DISPLAY_NAME + '：会话名录 / 信箱 / 诊断'

    /** 样式元素 id（只注入一次，避免重复插入）。 */
    const STYLE_ID = 'dsh-harness-wbc-style'
    /**
     * 面板尺寸与排版。
     * 为何需要（用户反馈「3 轮信就炸了」）：官方 Modal 缺省很窄，长正文（信件、名录简介）
     * 会挤成细长一条、可读性极差。这里给弹窗定宽 + 内容区限高内滚，
     * 并让长文本正常换行而不是溢出。
     */
    const PANEL_CSS = [
      '.wbc-modal{width:min(920px,92vw);max-width:none;}',
      '.wbc-content{max-height:min(72vh,760px);overflow-y:auto;}',
      '.wbc-body{font-size:13px;line-height:1.75;}',
      '.wbc-body .wbc-mail{white-space:pre-wrap;word-break:break-word;}',
      '.wbc-body .wbc-long{word-break:break-all;}',
      '.wbc-cols{display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:start;}',
      '@media (max-width:760px){.wbc-cols{grid-template-columns:1fr;}}',
    ].join('')

    /** 注入面板样式（幂等）。 */
    function installStyles() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = PANEL_CSS
      document.head.appendChild(style)
    }

    /** 端点前缀（与宿主 CONSTANTS.routePrefix 同值，跨端契约）。 */
    const ROUTE_PREFIX = '/dsh-harness-wbc'
    /**
     * 写令牌头名（与宿主 CONSTANTS.tokenHeader 同值）。
     * 注意：请求头里必须写**字面量键**而非计算属性 `[TOKEN_HEADER]` ——
     * 契约测试靠字面量比对宿主的头名，计算属性会让它（正确地）抓不到。
     */
    const TOKEN_HEADER = 'x-wbc-token'
    /** 拉取超时：8 秒足够本机回环，超时即视为宿主未就绪。 */
    const FETCH_TIMEOUT_MS = 8000
    /** 诊断结果最多显示条数（面板空间有限）。 */
    const MAX_FINDINGS_SHOWN = 12
    /** 触发器位置：Agent Teams 用 -20，本插件取其右侧故更大。 */
    const TRIGGER_ORDER = -19
    /** 触发器槽位。 */
    const SLOT_HEADER_ACTIONS = 'conversation.session.header.actions'

    // ── 数据访问 ────────────────────────────────────────────────────────────
    let writeToken = null

    function getJson(path) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      return fetch(ROUTE_PREFIX + path, { signal: controller.signal })
        .then((response) => response.json())
        .then((payload) => {
          clearTimeout(timer)
          if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
            throw new Error((payload && payload.error) || '宿主返回异常响应')
          }
          return payload.value
        }, (error) => { clearTimeout(timer); throw error })
    }

    /** 写令牌由宿主 /guard 提供；写端点要求 content-type + 同源 + 令牌。 */
    function ensureToken() {
      if (writeToken !== null) return Promise.resolve(writeToken)
      return getJson('/guard').then((value) => {
        writeToken = value && value.token ? value.token : ''
        return writeToken
      })
    }

    function postJson(body) {
      return ensureToken().then((token) => fetch(ROUTE_PREFIX + '/mail', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wbc-token': token },
        body: JSON.stringify(body),
      })).then((response) => response.json()).then((payload) => {
        if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
          throw new Error((payload && payload.error) || '宿主返回异常响应')
        }
        return payload.value
      })
    }

    // ── 面板 ────────────────────────────────────────────────────────────────
    /**
     * findings 的级别 → StateDot 的 `state` 取值。
     * StateDot 的合法取值（读官方实现）：done / warning / ongoing / error / idle。
     */
    const FINDING_STATE = { error: 'error', warn: 'warning', info: 'done' }

    function LabelRow(props) {
      return h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline', lineHeight: 1.7 } }, [
        h('span', { key: 'k', style: { minWidth: '72px', opacity: 0.62, flex: '0 0 auto' } }, props.label),
        h('span', { key: 'v', style: { wordBreak: 'break-all' } }, props.value),
      ])
    }

    function SectionTitle(props) {
      return h('div', { style: { marginTop: '14px', marginBottom: '6px', fontWeight: 600 } }, props.children)
    }

    /**
     * 可折叠区块，**默认收起**（用户要求）。
     * 用官方 DisclosureRow，视觉与其它面板一致；展开状态归本组件所有。
     */
    function Section(props) {
      const [open, setOpen] = react.useState(false)
      return h(primitives.DisclosureRow, {
        title: props.title,
        open,
        expandable: true,
        expandOnRowClick: true,
        onToggle: () => setOpen((v) => !v),
      }, open ? h('div', { className: 'wbc-body' }, props.children) : null)
    }

    function Panel() {
      const [state, setState] = react.useState({ phase: 'loading' })
      const [nonce, setNonce] = react.useState(0)
      /** 操作反馈（删除结果等）——显式展示，不静默吞掉。 */
      const [notice, setNotice] = react.useState('')

      react.useEffect(() => {
        let alive = true
        Promise.all([getJson('/status'), getJson('/diagnose'), getJson('/directory'), getJson('/claims'), getJson('/mail')])
          .then(([status, diagnose, directory, claims, mail]) => {
            if (alive) setState({ phase: 'ready', status, diagnose, directory, claims, mail })
          })
          .catch((error) => { if (alive) setState({ phase: 'error', message: String(error && error.message ? error.message : error) }) })
        return () => { alive = false }
      }, [nonce])

      /**
       * 删除一封信（用户要求：用户需要可以去管理信箱、删除信件）。
       * 失败时把错误放回 state 展示，不静默。
       */
      const deleteLetter = (id) => {
        postJson({ op: 'delete', id })
          .then((value) => { setNotice(value && value.note ? value.note : ('已删除 ' + id)); setNonce((n) => n + 1) })
          .catch((error) => setNotice('删除失败：' + String(error && error.message ? error.message : error)))
      }

      if (state.phase === 'loading') return h('div', { style: { opacity: 0.7 } }, '正在读取' + DISPLAY_NAME + '状态…')
      if (state.phase === 'error') {
        return h('div', null, [
          h('div', { key: 'e', style: { color: 'var(--dsw-alias-label-error, #d66)' } }, '读取失败：' + state.message),
          h(primitives.Button, { key: 'r', onClick: () => setNonce((n) => n + 1) }, '重试'),
        ])
      }

      const { status, diagnose, directory, claims } = state
      const findings = (diagnose && Array.isArray(diagnose.findings)) ? diagnose.findings : []
      const sessions = (directory && Array.isArray(directory.sessions)) ? directory.sessions : []
      const reported = sessions.filter((s) => (s.name !== null && s.name !== '') || (s.intro !== null && s.intro !== ''))
      const claimItems = (claims && Array.isArray(claims.items)) ? claims.items : []

      const children = [
        h('div', { key: 'summary' }, [
          h(LabelRow, { key: 's', label: '会话', value: `根 ${status.roots} · 子代理 ${status.subagents} · 活跃 ${status.active}` }),
          h(LabelRow, { key: 'm', label: '信箱', value: `待投递 ${status.mail.pending} · 已投递 ${status.mail.delivered} · 批准 ${status.mail.approved} · 驳回 ${status.mail.rejected}` }),
          h(LabelRow, { key: 'c', label: '租约', value: `${claimItems.length} 个资源被占用` }),
        ]),
        h('div', { key: 'actions', style: { display: 'flex', gap: '8px', marginTop: '10px' } }, [
          h(primitives.Button, { key: 'r', icon: h(primitives.IconRefreshOutlineRegular, { size: 16 }), onClick: () => setNonce((n) => n + 1) }, '刷新'),
          h(primitives.Button, {
            key: 's',
            icon: h(primitives.IconSearchOutlineRegular, { size: 16 }),
            onClick: () => { postJson({ op: 'rescan' }).then(() => setNonce((n) => n + 1)).catch(() => setNonce((n) => n + 1)) },
          }, '重扫会话'),
        ]),
      ]

      // ① 信箱管理（用户要求：用户需要可以去管理信箱、删除信件）—— 默认收起
      const mailItems = (state.mail && Array.isArray(state.mail.items)) ? state.mail.items : []
      const mailRows = mailItems.length === 0
        ? h('div', { style: { opacity: 0.65 } }, '信箱为空')
        : h('div', null, mailItems.slice().reverse().map((m) => h('div', {
          key: m.id,
          style: { borderTop: '1px solid rgba(128,128,128,0.25)', padding: '6px 0' },
        }, [
          h('div', { key: 'h', style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
            h('span', { key: 'id', style: { fontWeight: 600 } }, m.id),
            h(primitives.Tag, { key: 'k' }, m.kind === 'request' ? '请求' : '消息'),
            h(primitives.Tag, { key: 's' }, m.status === 'pending' ? '待投递' : m.status),
            h('span', { key: 'f', style: { opacity: 0.7 } }, `${String(m.fromName ?? m.from).slice(0, 28)} → ${String(m.to).slice(0, 28)}`),
            h(primitives.Button, {
              key: 'del',
              icon: h(primitives.IconTrashOutlineRegular, { size: 14 }),
              onClick: () => deleteLetter(m.id),
            }, '删除'),
          ]),
          h('div', { key: 'b', className: 'wbc-mail', style: { opacity: 0.85, marginTop: '2px' } }, String(m.body ?? '').slice(0, 300)),
        ])))
      children.push(h(Section, { key: 'mb', title: `信箱管理（${mailItems.length} 封）` }, mailRows))
      if (notice !== '') {
        children.push(h('div', { key: 'nt', style: { marginTop: '6px', opacity: 0.85 } }, notice))
      }

      // ② 诊断结果
      const diagRows = findings.length === 0
        ? h('div', { style: { opacity: 0.65 } }, '无异常')
        : h('div', null, findings.slice(0, MAX_FINDINGS_SHOWN).map((f, i) => h('div', {
          key: 'f' + i,
          style: { display: 'flex', gap: '8px', alignItems: 'baseline', lineHeight: 1.7 },
        }, [
          h(primitives.StateDot, { key: 'd', state: FINDING_STATE[f.level] ?? 'idle' }),
          h('span', { key: 'a', style: { opacity: 0.7, minWidth: '84px' } }, String(f.area ?? '')),
          h('span', { key: 'm', style: { wordBreak: 'break-word' } }, String(f.message ?? '')),
        ])))
      children.push(h(Section, { key: 'dt', title: `诊断（${findings.length}）` }, diagRows))

      // ③ 会话名录
      const dirRows = reported.length === 0
        ? h('div', { style: { opacity: 0.65 } }, '暂无会话自报身份')
        : h('div', null, reported.map((s, i) => h('div', {
          key: 's' + i,
          style: { lineHeight: 1.7, marginBottom: '2px' },
        }, [
          h('span', { key: 'n', style: { fontWeight: 600 } }, String(s.title ?? '(无标题)')),
          s.isSubagent === null ? h(primitives.Tag, { key: 'k' }, '未知') : null,
          s.active ? h(primitives.Tag, { key: 'a' }, '活跃') : null,
          h('div', { key: 'i', style: { opacity: 0.65, wordBreak: 'break-word' } },
            `自报 ${String(s.name ?? '(无名)')} ｜ ${String(s.intro ?? '')} ｜ ${String(s.id)}`),
        ])))
      children.push(h(Section, { key: 'st', title: `会话名录（已自报 ${reported.length} / 共 ${sessions.length}）` }, dirRows))

      // ④ 资源租约
      const claimRows = claimItems.length === 0
        ? h('div', { style: { opacity: 0.65 } }, '当前无人占用共享资源')
        : h('div', null, claimItems.map((c, i) => h('div', {
          key: 'c' + i,
          style: { lineHeight: 1.7, wordBreak: 'break-all' },
        }, [
          h('span', { key: 'r', fontWeight: 600 }, String(c.resource)),
          h('div', { key: 'm', style: { opacity: 0.65 } }, `持有者 ${String(c.holder)} ｜ 到期 ${String(c.expiresAt).replace('T', ' ').slice(0, 19)}`),
        ])))
      children.push(h(Section, { key: 'ct', title: `资源租约（${claimItems.length}）` }, claimRows))

      return h('div', null, children)
    }

    /** 会话头部触发器：图标按钮 + 模态面板。 */
    function WbcAction() {
      const [open, setOpen] = react.useState(false)
      return h(react.Fragment, null, [
        h(primitives.Button, {
          key: 'trigger',
          icon: h(primitives.IconUsersOutlineRegular, { size: 16 }),
          title: PANEL_TITLE,
          'aria-label': DISPLAY_NAME,
          onClick: () => setOpen(true),
        }),
        h(primitives.Modal, {
          key: 'modal',
          open,
          onClose: () => setOpen(false),
          title: PANEL_TITLE,
          closeLabel: '关闭',
          className: 'wbc-modal',
          contentClassName: 'wbc-content',
        }, open ? h(Panel) : null),
      ])
    }

    const inject = ['slots']
    function apply(ctx) {
      installStyles()
      ctx.effect(() => ctx.slots.inject(SLOT_HEADER_ACTIONS, () => ctx.slots.register({
        name: SLOT_HEADER_ACTIONS,
        id: 'dsh-harness-wbc',
        order: TRIGGER_ORDER,
      }, WbcAction)), 'dsh-harness-wbc: header action')
    }

    return { inject, apply }
  },
})
