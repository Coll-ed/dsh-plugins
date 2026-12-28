/**
 * dsh-read-aloud —— client 半。
 *
 * 在每条助手消息的操作栏插一个朗读按钮，四个状态：
 *   空闲（喇叭）→ 加载中（旋转圈，点一下可取消）→ 播放中（蓝色停止块）→ 出错（红色感叹号）
 *
 * 2026-11-14 改动：
 *  · 用户要求：等模型合成/加载音频这段时间要有旋转动画，否则点了没反应像卡死。
 *  · 音频走 fetch → blob → <audio>，非 2xx 时把接口返回的 error/detail 原文暴露到 title 与 console。
 *  · 加载中可取消（AbortController），不会出现点了停不下来。
 */
window.__ModuleLoader__.load({
  id: '@dsh-external/dsh-read-aloud',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const C = {
      idle: 'currentColor',
      loading: '#3b82f6',
      playing: '#3b82f6',
      error: '#ef4444',
    }

    const SPIN_STYLE_ID = 'dsh-read-aloud-spin'

    /** 旋转关键帧只注入一次。 */
    function ensureSpinStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(SPIN_STYLE_ID)) return
      const style = document.createElement('style')
      style.id = SPIN_STYLE_ID
      style.textContent = '@keyframes dshReadAloudSpin{to{transform:rotate(360deg)}}'
      document.head.appendChild(style)
    }

    const BTN = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 22,
      height: 22,
      padding: 0,
      border: 'none',
      borderRadius: 6,
      background: 'transparent',
      cursor: 'pointer',
      lineHeight: 1,
      color: 'inherit',
    }

    const svg = {
      width: 14,
      height: 14,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    }

    function IconSpeaker() {
      return h('svg', svg,
        h('path', { d: 'M11 4.5 6.5 8H3v8h3.5L11 19.5z' }),
        h('path', { d: 'M15.2 8.8a4.6 4.6 0 0 1 0 6.4' }),
        h('path', { d: 'M18.2 5.8a8.7 8.7 0 0 1 0 12.4' }),
      )
    }

    function IconStop() {
      return h('svg', Object.assign({}, svg, { fill: 'currentColor', stroke: 'none' }),
        h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }),
      )
    }

    function IconAlert() {
      return h('svg', svg,
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M12 7.5v5.5' }),
        h('path', { d: 'M12 16.5h.01' }),
      )
    }

    /** 加载中：缺一个口的圆环 + 旋转。 */
    function IconSpinner() {
      return h('svg', Object.assign({}, svg, {
        style: { animation: 'dshReadAloudSpin 900ms linear infinite', transformOrigin: '50% 50%' },
      }),
        h('circle', { cx: 12, cy: 12, r: 8.5, opacity: 0.25 }),
        h('path', { d: 'M12 3.5a8.5 8.5 0 0 1 8.5 8.5' }),
      )
    }

    /** 把失败原因压成一句人话（保留原文，方便定位）。 */
    async function explainFailure(response) {
      let body = ''
      try { body = await response.text() } catch { /* 读不出就算了 */ }
      let detail = body
      try {
        const json = JSON.parse(body)
        detail = json?.detail || json?.error || body
        if (json?.hint) detail += '（' + json.hint + '）'
      } catch { /* 不是 JSON */ }
      return `HTTP ${response.status}：${String(detail).slice(0, 200)}`
    }

    function SpeakButton(props) {
      const messageId = props.messageId
      const sessionId = props.sessionId
      const [phase, setPhase] = React.useState('idle') // idle | loading | playing | error
      const [errorText, setErrorText] = React.useState(null)
      const audioRef = React.useRef(null)
      const blobRef = React.useRef(null)
      const abortRef = React.useRef(null)

      React.useEffect(function () {
        ensureSpinStyle()
        return function () {
          const a = audioRef.current
          if (a) { try { a.pause() } catch { /* ignore */ } }
          const ac = abortRef.current
          if (ac) { try { ac.abort() } catch { /* ignore */ } }
          const url = blobRef.current
          if (url) { try { URL.revokeObjectURL(url) } catch { /* ignore */ } }
          blobRef.current = null
        }
      }, [])

      const stopEverything = React.useCallback(function () {
        const ac = abortRef.current
        abortRef.current = null
        if (ac) { try { ac.abort() } catch { /* ignore */ } }
        const a = audioRef.current
        if (a) { try { a.pause(); a.currentTime = 0 } catch { /* ignore */ } }
        setPhase('idle')
      }, [])

      const onClick = React.useCallback(async function () {
        // 加载中 / 播放中 → 点一下取消
        if (phase === 'loading' || phase === 'playing') {
          stopEverything()
          return
        }

        setErrorText(null)
        setPhase('loading')

        let audio = audioRef.current
        if (!audio) {
          audio = new Audio()
          audio.preload = 'auto'
          audio.addEventListener('ended', function () { setPhase('idle') })
          audio.addEventListener('error', function () {
            setPhase('error')
            setErrorText('音频解码失败（返回的不是可播放的 WAV）')
          })
          audioRef.current = audio
        }

        const url =
          '/dsh-read-aloud?sessionId=' + encodeURIComponent(sessionId || '') +
          '&messageId=' + encodeURIComponent(messageId || '')

        const controller = new AbortController()
        abortRef.current = controller

        try {
          const response = await fetch(url, { signal: controller.signal })
          if (!response.ok) throw new Error(await explainFailure(response))
          const blob = await response.blob()
          if (blob.size === 0) throw new Error('返回了 0 字节音频')

          if (blobRef.current) { try { URL.revokeObjectURL(blobRef.current) } catch { /* ignore */ } }
          const objectUrl = URL.createObjectURL(blob)
          blobRef.current = objectUrl
          audio.src = objectUrl

          await audio.play()
          abortRef.current = null
          setPhase('playing')
        } catch (err) {
          abortRef.current = null
          // 用户主动取消不算错
          if (err && (err.name === 'AbortError' || err.code === 20)) {
            setPhase('idle')
            return
          }
          const message = String((err && err.message) || err || '未知错误')
          setPhase('error')
          setErrorText(message)
          try { console.error('[read-aloud] 失败:', message) } catch { /* ignore */ }
        }
      }, [phase, sessionId, messageId, stopEverything])

      const color = phase === 'error' ? C.error : (phase === 'idle' ? C.idle : C[phase])
      const tip = phase === 'error'
        ? '朗读失败：' + errorText
        : phase === 'loading'
          ? '正在合成音频…（点一下取消）'
          : phase === 'playing'
            ? '停止朗读'
            : '用 stella（海星女声）朗读这条消息'

      let icon
      if (phase === 'error') icon = h(IconAlert)
      else if (phase === 'loading') icon = h(IconSpinner)
      else if (phase === 'playing') icon = h(IconStop)
      else icon = h(IconSpeaker)

      return h('button', {
        type: 'button',
        title: tip,
        'aria-label': phase === 'playing' ? '停止朗读' : (phase === 'loading' ? '取消朗读' : '朗读'),
        'aria-busy': phase === 'loading' ? 'true' : 'false',
        onClick: onClick,
        style: Object.assign({}, BTN, {
          color: color,
          opacity: phase === 'idle' ? 0.7 : 1,
          cursor: phase === 'loading' ? 'progress' : 'pointer',
        }),
      }, icon)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.chat.assistant-actions', function () {
          return ctx.slots.register({
            name: 'conversation.chat.assistant-actions',
            id: 'read-aloud',
            order: 6,
            inject: function (sessionId) {
              return { sessionId: sessionId }
            },
          }, SpeakButton)
        })
      },
    }
  },
})
