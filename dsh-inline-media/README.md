# @dsh-external/dsh-inline-media

在 DSH 会话里**内嵌播放器**：模型写一行 `[[play:绝对路径]]`，消息里就长出原生播放器（播放/暂停/进度条/静音），不弹窗口、不是悬浮层。

## 作用

把本地媒体文件变成会话内可播放/可查看的元素：

| 类型 | 扩展名 | 渲染成 |
|---|---|---|
| 视频 | mp4 webm mov m4v mkv ogv avi 3gp | `<video controls>`，16:9，可拖动进度条 |
| 音频 | mp3 m4a wav flac ogg opus aac | `<audio controls>` |
| 图片 | png jpg jpeg gif webp bmp svg avif | `<img>`（GIF 自动播放） |

## 用法

在回复正文里单独写一行：

```
[[play:D:\AI\AI实验室\media\clip.mp4]]
```

**注意**：
- 本地：路径必须**绝对路径**，文件必须**存在**
- 网络：支持 `http://` / `https://` **直链**，host 用 **302** 交给浏览器自己拉流（不代理，所以原站的防盗链仍生效）
- 无后缀的 URL（搜索解析出的直链常见形态）**默认按视频**渲染
- **不要用反引号包**（`` `[[play:...]]` `` 会被 Markdown 变成代码块，插件按设计跳过代码块）
- 单文件上限 512 MB（仅本地路径；网络直链不受此限，由浏览器直接拉）
- 标记会被**就地替换**成播放器（不是追加在旁边）

## 实现

**host 半**（`index.js`）：
- `ctx.webServer.register({ kind:'exact', path:'/inline-media', handler })` 注册流式路由
- **两种模式**：`?path=<本地绝对路径>` → Range 流式返回；`?src=<http(s) 直链>` → **302 重定向**（媒体元素会跟随且不受 CORS 限制；不代理以避开大文件与超时）
- 支持 **HTTP Range**（`bytes=start-end` → `206 + Content-Range`），大文件可拖动进度条
- `Cache-Control: private, max-age=60` —— 让浏览器复用已下载片段（用 `no-cache` 会导致**只能向前 seek、向后失败**，已踩过）
- 安全：只放行白名单后缀 + 绝对路径 + 普通文件 + ≤512MB

**client 半**（`lib/client.js`）：
- `window.__ModuleLoader__.load({ id: '<包名>', factory })`（classic script，不能用 ESM `export`）
- `id` 必须与包名完全一致（否则 `duplicate factory registration`）
- `MutationObserver` 监听 `childList` + `characterData`，`WeakSet` 记录已处理文本节点
- **就地替换**文本节点（`replaceChild`），不是 `insertBefore` 追加 —— 追加的节点不在 React 虚拟 DOM 里，重渲染即被清掉
- **绝不改动编辑区**（composer / input / textarea / contenteditable / role=textbox / pre / code）

## 排障要点（血泪）

| 现象 | 原因 |
|---|---|
| 播放器不出现，右下角也没绿标 | client 半没被装配（`dsh.client` 声明 + 重启） |
| 标记消失但无播放器 | 旧实现 `nodeValue=replace` 抹了标记却没插入成功 |
| 能向前 seek、不能向后 | 响应头 `Cache-Control: no-cache` |
| `Unexpected token 'export'` | client 写成了 ESM，浏览器按 classic script 执行 |
| `duplicate factory registration` | `ModuleLoader.load` 的 `id` 与包名不一致 |

## 致谢

实现思路参考 [media-preview](https://github.com/xiaokaizhou/dsh-media-preview)（xiaokaizhou）：
就地替换文本、`WeakSet` 去重、`characterData` 监听、编辑区防护。
