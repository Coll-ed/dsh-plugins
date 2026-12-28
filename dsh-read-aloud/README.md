# dsh-read-aloud —— 每条助手消息一个朗读按钮（DeepSeek TTS · stella）

## 是什么

助手消息的操作栏多一个 🔊。点它 → 宿主调 DeepSeek TTS 合成 WAV → 浏览器 `<audio>` 播放；播放中同一位置变成 ⏹，点即停。

## 界面与交互

| 状态 | 图标 | 行为 |
|---|---|---|
| 空闲 | 线框喇叭（`currentColor`） | 点击开始 |
| **加载中** | **旋转圈（蓝色，900ms 一圈）** | **等合成时可点一下取消** |
| 播放中 | 线框停止（`#3b82f6`） | 点击 `audio.pause()`，立刻停 |
| 出错 | 圆圈感叹号（`#ef4444`） | 悬停看 title 里的**原始错误** |

- 只在**点击时**才合成，不自动朗读、不预取。
- 播放结束自动复位成喇叭（监听 `ended`）。
- 再次播放**同一条**消息：URL 不变 + 宿主缓存命中 → 不重复计费。

## 端点（前缀 `/dsh-read-aloud`）

| 请求 | 作用 |
|---|---|
| `GET ?sessionId=&messageId=` | 合成或读缓存该消息的 WAV；响应头 `x-read-aloud-cache: hit\|miss` 直接标出命中与否 |
| `GET /cache` | 缓存统计 `{dir, files, bytes}` |
| `GET /cache?clear=1` | 清空缓存（返回删除条数与清空后的统计） |
| `GET /state` | 兼容路由：早期 client 用来查播放状态 |
| `GET /stop` | 兼容路由：client 现在用 `audio.pause()` |

错误码：`session_not_found` 404 / `no_readable_text` 422 / `missing_api_key` 503 / `tts_upstream_<status>` 502 / `tts_unreachable` 502。

## 宿主侧音频缓存（2026-11-14 补，同日改位置与生命周期）

**为什么不是浏览器缓存**：`cache-control: max-age` 只活在这个页面里，换个页面/重启就没了；而且同一句话出现在两条不同消息里时，URL 不同 → 浏览器缓存不共享 → 会重复扣费。

**做法**：

- 键 = `sha256(voice | format | filter_markdown | text)`，**与 messageId 无关**。所以「同一句话」不管出现在哪条消息里，都只合成一次。
- 位置：**插件仓库里** —— `<插件>/.cache/tts/<64位哈希>.wav`。不放 `$DSH_HOME`，卸载插件即一起消失。
- **生命周期 = 本次 DSH 存活时间**：启动时先清一次（兜住上次异常退出留下的残留），进程退出时再清一次（`process.once('exit')` + SIGINT/SIGTERM 各挂一次，重载不会重复挂）。
- 可用环境变量 `DSH_READ_ALOUD_CACHE` 覆盖（自检脚本用它指到临时目录）。
- 只存 WAV，**不存原文** —— 文件名是哈希，会话内容不会被复制到缓存目录。
- 写入先落 `.tmp-<uuid>` 再 `rename`，避免并发读到半截文件。
- 会话内的上限：200 MB / 300 个文件，超了按 mtime 从旧到新淘汰。

## 计费边界（说清楚，别误会）

- 同一句话：**只付一次**（宿主缓存）。
- 换了音色、换了格式、原文改了一个字：算新句，重新合成。
- DeepSeek TTS 价格 1.5 元/万字符（5 折价，原价 3 元）；汉字按 2 字符计。
- 命中缓存时**完全不发网络请求**，连 API key 都不解析。

## 自检

```text
node tests/verify-cache.mjs
```

桩 `ctx` + 桩 `fetch`，真跑 5 次请求，15 项断言：首次走上游 / 二次命中 / **不同消息但同文本也命中** / `/cache` 统计 / 清空后再请求重新走上游。跑完删临时目录。

## 踩过的坑（2026-11-14）

**「朗读炸了」= DeepSeek TTS 返回的是流式 WAV。**

它把 RIFF 的 size 与 `data` 块的 size 都写成 `0xFFFFFFFF`（"长度未知"）。curl 拿到的是
`HTTP 200` + 合法音频字节，所以宿主侧看起来完全正常、缓存也写进去了 —— 但浏览器解码器
不认这种头，`<audio>` 直接触发 error，用户只看到一个红色感叹号。

实测证据（修复前缓存文件头）：

```
riffSize = 4294967295   实际 5072676   ← 不自洽
data size = 4294967295  实际 5072640   ← 不自洽
```

修法：`repairWavHeader()` 把两个字段补成真实长度，**写盘时修、读缓存时修、回包时修**
（读时修让修复前留下的坏文件也能被救）。另有 `tools/fix-wav-headers.mjs` 可就地批量修补。

同时把客户端从 `audio.src = url` 改成 `fetch → 检查状态码 → blob → 播`：非 2xx 时把
接口返回的 `error`/`detail` **原文**写进按钮 title 与控制台，不再是笼统的「检查 API key」。

## 运维注意

- **改了宿主代码必须重启 DSH**：`ctx.webServer.register` 对同一 `(kind, path)` 会抛
  `webserver: duplicate prefix route`。
  实测结论（2026-11-14）：**加「撞名重试」也救不回来** —— 旧 fiber 的 dispose 是**按路径**
  删路由的，新 fiber 哪怕重试到旧 fiber 释放后才注册成功，旧 fiber 随后一删，路由照样消失。
  所以带路由的插件**只能重启**，热重载永远无效。
- **改了客户端代码也必须重启**：`lib/client.js` 在启动时被收进 WebBootGraph 模块表，
  页面 Ctrl+R 拿不到新代码。
- API key 只在宿主侧用 `ctx.credentials.resolve('DEEPSEEK_API_KEY')` 取，**绝不下发浏览器**。
