# dsh-qq —— QQ 遥控模式

把手机 QQ 变成这台电脑的遥控器：手机发一句 → 本模式的会话收到一轮指令 → 它干活 / 用信箱派活 → 回复写回 QQ。

## 它做什么

一个 bundle，只声明**一个模式（agent preset）**：`qq` / 「QQ 遥控」。在这个模式里，工具集是刻意最小化的：

| 组成 | 作用 |
|---|---|
| `@deepseek-ai/dsh-persona` | 人设：遥控值班员，只有「我的手机」发来的是指令 |
| `dsh-qq`（本包） | `qq_start` / `qq_status` / `qq_inbox` / `qq_stop` |
| `@deepseek-ai/dsh-tool-bash` | 唯一额外工具：用来调信箱 HTTP（见 tool-manual §8） |

**注意**：插件本体不在宿主层挂载，只在这个模式里加载（`cordis.patch.yml` 里没有宿主层 insert）。

## 为什么读通知总线

实测（2026-11-27，本机 QQ 9.9.21）：

| 通道 | 结果 |
|---|---|
| `UserNotificationListener`（WinRT） | ✅ `GetAccessStatus() = Allowed`，非打包进程直接可用；一次调用拿到 `我的手机` + `你好` |
| `wpndatabase.db` 直读 | ⚠️ 有 QQ 的记录（handler PrimaryId = `QQ`），但**写入有延迟**（19:28 的通知到 19:30 才落盘），不能当实时源 |
| 全屏截屏 + 像素差 | ❌ 弹窗几秒就消失；锁屏时通知内容按设置被隐藏；右下角还压着桌宠，误报严重 |
| QQ 窗口 PrintWindow | ✅ 锁屏可读，但要求会话窗口保持打开，且回答不了“有没有新消息” |

所以：**抓取用通知 API**（实时、无 OCR、与锁屏无关），落盘用临时文件夹（不烧 token）。

## 数据流

```
手机 QQ ──▶ QQ 客户端 ──▶ Windows 通知总线
                              │
                    qq-watch.ps1（PowerShell 5.1，常驻）
                              │ JSON 行（stdout）
                     lib/index.js（宿主内）
                       ├─ 每条落盘 %TEMP%\dsh-qq\inbox\qq-YYYY-MM-DD.jsonl + latest.json
                       └─ 发送者 ∈ wakeSenders（默认「我的手机」）→ agent.followup() 唤醒本轮
```

- **落盘**：每条消息一个 JSON 行，附带发送者/正文/时间/通知 id。群聊和别人的消息都落盘但**不唤醒**，所以闲聊不花 token。
- **唤醒**：`qq_start` 时抓住调用方 agent 的 live 引用，直接 `followup`，不做会话解析（信箱那套 `resolveAgent` 是它失败时的退路，本版没接）。
- **基线**：首次查询会把历史通知全部记为已见（输出 `baseline`），重启不会把旧消息当成新指令。

## 唤醒契约（2026-11-27 踩坑，已修）

`agent.followup()` 吃的是**消息对象**，不是字符串：

```js
{
  id: 'dsh-qq-<run>-<seq>',                    // 必须唯一，否则与已 pending 的消息撞名
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'plugin:dsh-qq' },           // 必须非空且 ≠ 'plugin'（退役写法）
}
```

**上一版传的是字符串**，实测后果（用户量到的）：agent loop 拿到输入第一件事读 `.kind` 判类型 → 读 `undefined` 的属性 → 抛异常 → **整轮 16 毫秒结束，模型一次都没被调用**，内容从未进入上下文。更坏的是计数写在崩溃之前，`qq_status` 显示 `woken: 1`，看起来成功、实际空转。

现在的做法：

- `buildTrigger()` 造对象，`triggerProblem()` 在注入前复刻官方 v4 的 source 校验；
- 计数拆成 `wakeAttempts / woken / wakeErrors`，**只有 followup 正常返回才记 `woken`**；
- `qq_status` 同时给出 `lastWakeAt`，用来区分“发过”和“真跑起来”。

依据来自本机已在用的 `dsh-harness-wbc`（同一个 API、同一处用法）与其注释里记录的两次事故：缺 `source` 会让会话被判 corrupt（8 条会话永久打不开）；缺 `id` 会撞 pending。

## 回信：走 QQ 邮箱（SMTP 465）

自动回信**不能写进 QQ 客户端** —— 三条路都实测堵死（见上面「限制」）。所以回信走邮件：

```
qq_reply({ text })            # 发给自己
qq_reply({ probe: true })     # 只登录，不发信，回报服务器能力
```

配置在 `~/.dsh/dsh-qq/mail.json`（模板已生成）：

```json
{ "host": "smtp.qq.com", "port": 465, "user": "你的QQ邮箱", "authCode": "16位授权码", "to": "" }
```

- `authCode` 是 QQ 邮箱 → 设置 → 账户 → 开启 SMTP 后生成的**授权码**，不是 QQ 密码。
- 只从文件读，**不回显、不进日志**；工具只返回服务器受理行。
- 为什么自己写 SMTP 而不用 `Send-MailMessage`：它只做 STARTTLS，而 465 是隐式 TLS
  （实测 465 的能力表里没有 STARTTLS）。实现见 `lib/mail.js`，零依赖。
- 实测握手：TLSv1.3 / `AUTH LOGIN PLAIN` / `SMTPUTF8` / `8BITMIME`，中文正文与主题都走 RFC 2047/UTF-8。

这条通道的好处，正好是 QQ 直连写不进去的那些：**不抢焦点、锁屏也能发、没有「发错群」的风险**。

## 限制（实测过的，不是猜的）

1. **写回 QQ 只能走真实键鼠**。QQ 输入框是 Chromium：投递 `WM_CHAR` 返回 True 但一个字都不进（实测），UIA 树只有两层（实测）。所以回复需要桌面未锁屏。
2. **锁屏时收得到、发不出**：通知对象仍在（读没问题），但 `SetCursorPos` 会被拒绝。
3. 通知里只有「发送者 + 正文」两段文本（正文可能被 QQ 截断），**没有附件、没有历史**。完整历史要读 QQ 窗口，那部分未实现。
4. 一个宿主进程只跑一个抓取器。

## 安装

```powershell
# 需要 DSH 完全退出后再装（pnpm 会动 node_modules）
dsh plugin --profile desktop add "D:\AI\AI实验室\_plugins\dsh-qq"
```

装完重启 DSH，新建会话时选模式 **QQ 遥控**，然后让 agent 调 `qq_start`。

### 已知阻塞（2026-11-27）

本机当前装不上，报：

```
[ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF] This modules directory was created using a
different virtual-store-dir-max-length value. Run "pnpm install" to recreate the modules directory.
```

这不是插件的问题，是这个 profile 的 `node_modules` 与当前 pnpm 配置不一致。要修得在 **DSH 关闭**时、备份 `profiles/desktop/node_modules` 之后跑一次 `pnpm install` —— 有重建依赖树的风险，需要人盯着做。

## 回滚

- 卸载：`dsh plugin --profile desktop remove dsh-qq`
- 抓取器是子进程，宿主退出时会被 kill；手动兜底：`Get-Process powershell | Where-Object { $_.CommandLine -like '*qq-watch.ps1*' } | Stop-Process`
- inbox 目录不会自动清理，想清就删 `%TEMP%\dsh-qq`

## 已验证 / 未验证

已验证：`qq-watch.ps1` 单独跑通（`hello` → `baseline 6` → `bye`）；模块导入与语法通过（`name=dsh-qq inject=["tools"] apply=function`）；通知 API 能读出 QQ 那条「我的手机 / 你好」；重启后抓取器常驻（inbox 里同时有群消息与「我的手机」消息）；**回信通道 2026-11-27 实发成功** —— `smtp.qq.com:465` TLS1.3 + `AUTH LOGIN` 返回 235，`DATA` 被受理 `250 OK: queued as.`（374 字节中文正文）。

未验证：模式预设的激活（卡在安装）、`followup` 唤醒的实际效果、`qq_start → 收消息 → 唤醒` 的端到端闭环。
