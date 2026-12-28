# dsh-transcribe —— 本地音视频转文字（DeepSeek 官方 ASR）

## 两种用法

| 用法 | 入口 |
|---|---|
| 转写一个本地文件 | 工具 `transcribe_audio({ path, timestamps? })` |
| 让别的插件走标准接口 | 本地兼容端点 `http://127.0.0.1:37790/v1/audio/transcriptions` |

## 工具

```
transcribe_audio({ path: "D:\\x\\录音.m4a" })              → 纯文本
transcribe_audio({ path: "...", timestamps: true })       → 每片前加 [mm:ss]
```

内部流程：ffprobe 取时长 → ffmpeg 转 16kHz / 单声道 / 16-bit PCM → 按 **110 秒**切片 →
逐片 `POST https://api.deepseek.com/v1/tools/asr` → 拼接 → 删临时目录。

任意输入格式都行（mp3 / m4a / mp4 / mov / wav / flac…），调用方不用预处理。

## 本地兼容端点（为什么需要它）

watch-ears（原来是智谱）、video-storyboard / eac（原本是 OpenAI whisper）都只认
`${baseUrl}/audio/transcriptions` 这个形状。与其去 patch 两个第三方包（升级会被冲掉），
不如在本地起一个**同形状**的端点，内部转成 DeepSeek ASR —— 下游只改一个 URL。

- 端口**固定 37790**，只监听 `127.0.0.1`。不挂在 DSH 的 webServer 上：DSH 每次启动
  web 端口都会变，挂了的话下游配置每次重启都得改。
- `GET /health` → `{"ok":true,"engine":"deepseek-asr"}`
- `GET /v1/models` → 有条目（video-storyboard 的 doctor 会查这个路径）
- `POST /v1/audio/transcriptions`（multipart `file`）→ `{text, duration}`
- **localhost 调用不需要 key**（下游传什么 key 都可以，shim 不校验）

`server.unref()`：这个监听器不该把宿主进程钉在事件循环上。

## 官方限制与价格（别当成我们的限制）

| 项 | 值 |
|---|---|
| 单请求 | ≤8 MiB、≤120 秒，**不支持流式** |
| 格式 | 16-bit PCM WAV 或 Ogg Opus（WAV 采样率 8k–48k） |
| 声道 | 单声道或双声道；**双声道只识别左声道** → 我们一律下混单声道 |
| 语种 | 自动识别，21 种，无参数 |
| 价格 | **0.39 元/小时**（5 折，原价 0.78） |

我们额外的护栏：`maxMinutes` 默认 **30 分钟**，超了直接拒绝（避免失控扣费）；
单个切片超过 8 MiB 也会明确报错而不是硬传。

## 自检

```text
node tests/verify.mjs
```

真跑 ffmpeg 生成 3 秒正弦波，桩掉 `fetch`（不出网、不花钱），23 项断言覆盖：
工具定义形状、切片数、multipart 里确实是 16kHz 单声道、时间戳前缀、
超限拒绝、文件不存在、上游 400 带原始 message、临时文件已清理、
以及端点自身的 `/health`、`/v1/models`、转写与非法请求。

## 运维注意

- **没有 web 路由依赖 DSH 注册表**（用的是自己的 http server），所以这个小端点不受
  `duplicate prefix route` 影响；但工具注册仍可能撞名，撞了会记到
  `$DSH_HOME/dsh-transcribe/register.log` 并重试 20 × 250ms。
- 端口被占用时不会崩，只记一条失败日志，工具本体照常可用。
