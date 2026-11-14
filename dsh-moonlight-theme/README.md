# dsh-moonlight-theme —— moonlight 深蓝主题（照抄改版配色）

## 这是什么

把社区改版 Open DeepSeek Harness Desktop 的那套深靛蓝调色板（主题 id `moonlight`）
**按官方 0.2.0-rc.2 的插件契约重新实现**：只抄配色，不抄实现。

选中官方「深色」即得到这套深蓝 —— 因为它就是把 moonlight 的 11 个 token 覆盖在官方
深色调色板上。

| token | 值 |
|---|---|
| `--dsw-alias-bg-base` | `#111731` |
| `--dsw-alias-bg-layer-1` | `#181f3e` |
| `--dsw-alias-bg-layer-2` | `#20294d` |
| `--dsw-alias-bg-overlay` | `#303b65` |
| `--dsw-alias-border-l1` | `rgba(191, 202, 255, 0.10)` |
| `--dsw-alias-border-l2` | `rgba(191, 202, 255, 0.18)` |
| `--dsw-alias-brand-primary` | `#b8c7ff` |
| `--dsw-alias-label-primary` | `#f7f7ff` |
| `--dsw-alias-label-secondary` | `#bec5e8` |
| `--dsw-specific-sidebar-fill` | `#121a36` |
| `--dsw-specific-bubble` | `rgba(53, 65, 113, 0.88)` |

新增覆盖 `--dsh-boot-bg`（官方首帧脚本写入的启动底色），避免首帧与正文底色不一致。

## 为什么是这个形态（调研结论，不是拍脑袋）

1. **官方没有第三方主题注册接口**：`ctx.theme` / `registerTheme` 在 0.2.0-rc.2 的编译产物里
   **0 命中**；`preference` 的 settings schema 只接受 `light|dark|system`，第三方主题 id
   既存不进去也过不了校验（官方 README 原话：「第三方主题 id 仍是进程内扩展，
   不会跨越内置 settings schema」）。改版能做到「选 moonlight」，是因为它把 11 个主题
   **编译进了 ui-theme 注册表**。
2. **profile 无法覆盖官方包**：`dsh-app-boot` 的 `resolveBundleDir` 顺序是
   `[installAnchor, profileDir]` —— **安装目录优先**，profile 只能补充官方没有的包名。
   所以「把 ui-theme 放到 profile 里覆盖」不成立。
3. **改 app.asar 可行但要重启且升级即失效**，且桌面端运行中替换会让惰性读取错位。
4. 因此最干净的路是**新增一个客户端插件**：官方加载器会加载它、客户端模块系统会按
   `dsh.client` 伺服它的浏览器产物，它在浏览器里挂一段 `<style>`。

## 为什么能赢过官方样式表

选择器用 `:root body[data-ds-dark-theme]`，比官方的 `body[data-ds-dark-theme]`
多一层 `:root` 祖先选择器，**优先级更高**，因此不依赖样式插入顺序。
（官方首帧脚本在挂载前就把该属性写到 `<body>` 上，所以样式一定命中。）

## 文件

| 文件 | 作用 |
|---|---|
| `palette.js` | **唯一数据源**：11 个 token + 生成 CSS 的函数。宿主端与浏览器端共用 |
| `client.js` | 浏览器端产物：`window.__ModuleLoader__.load(...)` 注册工厂，`apply` 挂 `<style>`（幂等），提供 `dispose` 卸载 |
| `lib/index.js` | 宿主端入口：只需一个可加载模块（行为全在浏览器端） |
| `cordis.patch.yml` | bundle 补丁：把插件行插进配置档组合 |
| `tests/verify-client.mjs` | 离线自检：桩 DOM 真跑 `client.js`，10 项断言 + 与改版原值逐字段比对 |

## 装卸

装配（本机已验证）：

```text
node _plugins/_tools/install-theme-plugin.mjs <profile 目录> <本插件目录> [--apply]
```

由 Electron 独占管理的 profile **不能用官方 CLI**（会报
`profile "desktop" is managed exclusively by the Electron application`），
所以走等价手工路径：写清单 + 实体放进 `profile/node_modules`。

卸载：从 profile 清单的 `dependencies` 与 `dsh.profile.bundles` 里删掉本包，
再删 `profile/node_modules/@dsh-external/dsh-moonlight-theme`，重启即可。

## 升级注意

官方安装包升级会重建 profile 的 `node_modules`，本插件可能被清掉；
`_plugins/dsh-moonlight-theme` 是稳定源，重跑一次装配脚本即可。

想换成改版另外 7 套主题（`ocean`/`starlight`/`pirate`/`shinobi`/`rift`/`bubble`/`inspiration-collage`）：
改 `palette.js` 里的 `MOONLIGHT_TOKENS` 即可（改版的全部原值抽在
`_tmp-inspect/fork-themes.json`）。
