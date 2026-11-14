# fork-ui-theme

DSH 界面的 UI 主题补丁源码（TypeScript / TSX / CSS），从 `_tmp-inspect/fork-ui-theme` 收集。

| 文件 | 作用 |
|---|---|
| `src__boot-theme.ts` | 启动时注入主题，避免首屏闪白 |
| `src__theme-settings.ts` | 主题设置的读写 |
| `src__chat-background.ts` | 对话区背景（含纹理/渐变） |
| `src__client__AppearanceRow.tsx` | 设置页里的外观行控件 |
| `src__client__settings-store.ts` | 设置状态存储 |
| `src__client__styles.ts` / `src__styles__base.css` | 基础样式 |
| `src__styles__design-platform.css` | 设计平台专用样式（21.5 KB） |
| `src__client__index.ts` | 客户端入口（29.8 KB） |
| `src__index.ts` | host 入口 |

文件名里的 `__` 是原目录的路径分隔符（`src/client/AppearanceRow.tsx` → `src__client__AppearanceRow.tsx`），这是临时检查时摊平的结果。
