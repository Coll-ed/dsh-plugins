/**
 * dsh-moonlight-theme 浏览器端 bundle。
 *
 * ⚠️ 本文件会被 client-modules 拼接进一个**非 module 的 combo 脚本**（`/plugins/??a,b,c`），
 * 因此**绝对不能出现 import / export / 顶层 await**——否则浏览器报
 * `SyntaxError: Cannot use import statement outside a module`，整个 web boot 会失败。
 * 所以这里不 import palette.js：token 值内联在下方 TOKENS，并由
 * tests/verify-client.mjs 断言它与 palette.js 完全一致（防漂移）。
 *
 * 契约与 dsh-sound 等 web 插件一致：
 *   window.__ModuleLoader__.load({ id, factory })
 * 工厂被物化时返回 `{ inject, apply }`；`require` 只能解析宿主提供的模块名。
 */
window.__ModuleLoader__.load({
  id: '@dsh-external/dsh-moonlight-theme',
  factory: () => {
    'use strict'

    /** 官方用来切换深色调色板的属性（见 ui-theme 的 bootThemeBodyScript）。 */
    var DARK_ATTRIBUTE = 'data-ds-dark-theme'
    /** 官方首帧脚本写入的启动底色变量。 */
    var BOOT_BACKGROUND_VAR = '--dsh-boot-bg'
    /** 稳定 id：保证重复挂载只注入一次。 */
    var STYLE_ELEMENT_ID = 'dsh-moonlight-theme'

    /** moonlight 的 11 个 token 覆盖（与 palette.js 同值，由自检保证一致）。 */
    var TOKENS = {
      '--dsw-alias-bg-base': '#111731',
      '--dsw-alias-bg-layer-1': '#181f3e',
      '--dsw-alias-bg-layer-2': '#20294d',
      '--dsw-alias-bg-overlay': '#303b65',
      '--dsw-alias-border-l1': 'rgba(191, 202, 255, 0.10)',
      '--dsw-alias-border-l2': 'rgba(191, 202, 255, 0.18)',
      '--dsw-alias-brand-primary': '#b8c7ff',
      '--dsw-alias-label-primary': '#f7f7ff',
      '--dsw-alias-label-secondary': '#bec5e8',
      '--dsw-specific-sidebar-fill': '#121a36',
      '--dsw-specific-bubble': 'rgba(53, 65, 113, 0.88)',
    }

    /**
     * 生成覆盖用 CSS。
     * 选择器 `:root body[data-ds-dark-theme]` 比官方的 `body[data-ds-dark-theme]`
     * 多一层 `:root` 祖先，优先级更高，因此不依赖样式表插入顺序。
     */
    function buildCss() {
      var dark = ''
      for (var token in TOKENS) {
        if (!Object.prototype.hasOwnProperty.call(TOKENS, token)) continue
        dark += token + ':' + TOKENS[token] + ';'
      }
      var base = TOKENS['--dsw-alias-bg-base']
      return ':root{' + BOOT_BACKGROUND_VAR + ':' + base + ';background-color:' + base + '}'
        + ':root body[' + DARK_ATTRIBUTE + ']{color-scheme:dark;' + dark + '}'
    }

    /** 幂等挂载：已在文档里就直接返回既有元素。 */
    function install() {
      var existing = document.getElementById(STYLE_ELEMENT_ID)
      if (existing !== null) return existing
      var style = document.createElement('style')
      style.id = STYLE_ELEMENT_ID
      style.textContent = buildCss()
      document.head.appendChild(style)
      return style
    }

    /** 卸载：移除本插件挂的样式元素，供热重载/禁用时清理。 */
    function uninstall() {
      var existing = document.getElementById(STYLE_ELEMENT_ID)
      if (existing !== null) existing.remove()
    }

    var inject = []

    function apply() {
      install()
    }

    return { inject: inject, apply: apply, dispose: uninstall }
  },
})
