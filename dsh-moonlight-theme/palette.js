/**
 * moonlight 深色调色板 —— 唯一数据源。
 *
 * 色值照抄社区改版 Open DeepSeek Harness Desktop 的
 * `packages/client/ui-theme/src/client/index.ts` 主题注册项 `id: 'moonlight'`
 * （`colorScheme: 'dark'`）。只抄配色，实现走官方 0.2.0-rc.2 自己的契约。
 *
 * 宿主与浏览器两端共用本文件：宿主端据此生成要注入的 CSS 文本，浏览器端把它
 * 挂成 <style>，因此 token 只定义一次。
 */

/** 改版里的主题标识，仅用于文档与选择器注释。 */
export const THEME_ID = 'moonlight'

/** 官方用来切换深色调色板的属性（见 ui-theme 的 bootThemeBodyScript）。 */
export const DARK_ATTRIBUTE = 'data-ds-dark-theme'

/** 官方首帧脚本写入的启动底色变量，需一并覆盖，避免首帧与正文底色不一致。 */
export const BOOT_BACKGROUND_VAR = '--dsh-boot-bg'

/**
 * moonlight 的 11 个 token 覆盖。
 * `--dsw-alias-bg-base` 以 `:root` 变量形式覆盖首帧底色；其余在深色属性下生效。
 */
export const MOONLIGHT_TOKENS = Object.freeze({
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
})

/** 稳定 id：用于 <style> 元素的 id，保证重复挂载只注入一次。 */
export const STYLE_ELEMENT_ID = 'dsh-moonlight-theme'

/**
 * 生成要注入的 CSS。
 *
 * 选择器用 `:root body[data-ds-dark-theme]`——比官方的 `body[data-ds-dark-theme]`
 * 多一层 `:root` 祖先选择器，优先级更高，因此不依赖样式表插入顺序也能赢。
 * 另用 `:root` 覆盖首帧底色变量。
 *
 * @returns 覆盖用的 CSS 文本。
 */
export function buildThemeCss() {
  const darkDeclarations = Object.entries(MOONLIGHT_TOKENS)
    .map(([token, value]) => `${token}:${value}`)
    .join(';')
  const rootDeclarations = [
    `${BOOT_BACKGROUND_VAR}:${MOONLIGHT_TOKENS['--dsw-alias-bg-base']}`,
    `background-color:${MOONLIGHT_TOKENS['--dsw-alias-bg-base']}`,
  ].join(';')
  return `:root{${rootDeclarations}}`
    + `:root body[${DARK_ATTRIBUTE}]{color-scheme:dark;${darkDeclarations}}`
}
