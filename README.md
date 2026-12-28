# DSH 插件源码（自研）

> 来源：`D:\AI\AI实验室\_plugins\`，只收**自研**的 22 个（package.json 无 upstream repository 字段）。
> 第三方插件（better-sidebar / drawai / mermaid / mnemosyne / ops / purge / smooth-stream / usage-stats / xiangwriter-screen-control / eac-design-world / skills-management）未收录。
> 复制时排除了 `node_modules`、`dist`、`.git`、`*.bak`、`*.off`、以及 raw-html-v2 的运行时字体（约 50 MB woff2）。

## 说明

这些插件的 `lib/*.js` **就是源码本身**，不是编译产物——本机装的是 app.asar 版 DSH，没有源码 checkout，`dev_build_plugin` 的 tsc 构建跑不起来，所以直接以纯 JS 写成运行产物（改完无需构建，注入器直接加载）。

## 清单（22）

| 插件 | 版本 | 一句话 |
|---|---|---|
| dsh-careful | 0.1.0 | 行为约束：动手前先查官方文档，禁止上来就自己摸索造轮子 |
| dsh-absolute-honest | 0.1.0 | 绝对诚实：做了什么就是什么，回滚 ≠ 重写、恢复 ≠ 重建 |
| dsh-honest-report | 0.1.0 | 诚实报告约束：客观推理、不隐瞒、总结必须对应实际动作 |
| dsh-human-role-guard | 0.1.0 | 人类角色边界守卫：AI 把能自己干的活推给用户时当场纠正 |
| dsh-no-hardcode | 0.1.0 | 工程纪律 + 反硬编码：新增硬编码路径直接拦下，附 hardcode_scan |
| dsh-tool-timeout-guard | 0.0.1 | 工具调用强制超时：到点立刻返回明确错误，不再无限等 |
| dsh-injection-guard | 0.1.0 | 会话日志注入守卫：在落库那刻补齐 id/source/role，防写成 corrupt |
| dsh-command-ledger | 0.1.0 | `/ledger` 台账指令：把本会话定版变量记成 `来源:键 = 值` 一行一条 |
| dsh-hands | 0.0.1 | 让 agent 像人一样操作本机：截屏、移动鼠标、点击、敲键盘、聚焦窗口 |
| dsh-harness-wbc | 0.1.0 | 白细胞：DSH 内部跨会话名录与信箱（只读诊断 + 投递） |
| dsh-inline-media | 0.1.0 | 自动把消息里的本地媒体路径渲染成播放器（图片/视频/音频） |
| dsh-search-plus | 0.1.0 | 搜索增强：`web_search` 后自动提取网页内图片/视频直链 |
| dsh-raw-html-v2 | 0.8.0 | VCP 视觉通感协议 v2：AI 正文直接输出裸 HTML，前端替换渲染器 |
| dsh-video-closeup | 0.1.0 | 视频精读：画风帧、部位裁剪放大、低阈值平均帧与循环背景判定 |
| dsh-soundcheck | 1.0.5 | 本地音乐分析：audio → evidence（本地重打包） |
| dsh-moonlight-theme | 0.1.0 | moonlight 深蓝主题：把深靛蓝调色板折进官方 `--dsw-*` token |
| dsh-whale-bowl | 0.1.0 | 鲸鱼娘食盆：一个 DSH 面板，喂饭、饱食度、傲娇台词 |
| dsh-gate | 0.1.0 | 执行前闸门：把「先查证再动手」做成会拦人的前置检查 |
| dsh-qq | 0.1.0 | QQ 遥控模式：把手机 QQ 的指令接进 DSH |
| dsh-read-aloud | 0.1.0 | 每条助手消息一个朗读按钮（DeepSeek TTS · stella） |
| dsh-skill-recommend | 0.1.0 | skill 推荐：模型调工具触发一次独立路由 |
| dsh-transcribe | 0.1.0 | 本地音视频转文字（DeepSeek 官方 ASR） |

## 结构

每个插件目录保持原样：

```
dsh插件/<插件名>/
├── package.json
├── lib/            # 运行源码（host / client）
├── README.md
└── cordis.patch.yml
```

`dsh-raw-html-v2` 额外带 `assets/`（vcp-engine-v1 + katex/mermaid）、`docs/`、`styles/`、`tests/` 与多份设计文档（DESIGN / EDITORIAL / FRAMING / BREATH）。

## 未收录

- 第三方 11 个：保留上游出处，不放进个人作品集。
- 运行时字体与 `node_modules`：体积原因，需要时可从原目录取回。
