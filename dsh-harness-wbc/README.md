# @dsh-external/dsh-harness-wbc —— AI信箱

> 显示名：**AI信箱**（`CONSTANTS.displayName` / 客户端 `DISPLAY_NAME`，两端由契约测试校验一致）。
> 维护者：**AI信箱** —— 会话 `session-4f42d732-3f48-414c-8e72-a440303855a5`。
> **对信箱本身的 bug / 疑问请投给它**；不要投给已归档的旧维护者会话（那会因"归档拒投"被 400 拒绝，
> 表现为"插件无法使用"——真机发生过）。运行时宣言里的署名由 `config.maintainerSessionId` 拼出，
> **该 id 的唯一权威副本是 `lib/index.js` 的 `DEFAULTS.maintainerSessionId`**；换维护者改那里 + 本处文案。
> 包名与 `shortName` 保持 `dsh-harness-wbc` 不变 —— 路由、数据目录、systemPrompt section 名都依赖它，
> 改名只动给人看的文案。「白细胞」是它最初的名字（事故报告等历史文档仍沿用）。

DSH 内部**只读诊断** + **跨会话自描述名录、信箱与资源租约**，并给用户一个会话头部入口观测与调整。

> ## 当前状态：**已装配并在运行**（2026-10-05 重新验收通过）
>
> 2026-10-04 曾因**注入消息缺 `source` 字段**导致 8 条会话日志被判 corrupt、永久打不开
> （v4 格式要求每条 message 带生产者归属）。根因已修（注入前终检 + 回归断言）并已重新装配。
> 2026-10-05 的真机验收另修了三类：
> ① 注入/唤醒消息缺**唯一 `id`** ⇒ 宿主抛 `message "undefined" is already pending`，**整轮运行失败**；
> ② `agents.resume` 兜底缺模型控制 ⇒ 对方轮次在 `deployment:persona-prefix` 装配处失败（已禁用该兜底）；
> ③ 信件 id 复用（序号种子取"条目数"而非"最大现存 id"，删信/重载后会撞号）。
> 完整经过见 `_team/事故报告-白细胞导致会话损坏.md`。

## 为什么是这个形态

官方 Agent Teams **没有跨会话通道**：

```js
// dsh-experimental-agent-team
function TeamId(id) { return id }          // 团队 id 就是「会话根 agent 的 id」
const root = this.ctx.agents.get(...)       // 消息/中断只在本会话 agents 树内解析
// dsh-subagent
"UNAUTHORIZED": "subagent does not belong to this parent"
```

⇒ 兄弟会话无法互相唤醒，也无法把别人挂进自己的团队。所以本插件自己补一层：
**名录（互相知道）+ 信箱（能递话）+ 租约（声明我在改什么）+ 授权（不替别人决策）**。

## 实现形态（重要）

本插件是**手写 JS**（`lib/index.js` + `lib/client.js` 为唯一权威实现），**不走 TS 构建**。原因：
本机 DSH 是 asar 打包版，没有源码检出（`build.sh` 需要 `packages/core/tools`、`vendor/cordis`），
且离线拿不到 `tsc`/`tsdown`。脚手架生成的 TS 源码已删除，避免同一逻辑两份。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `…/status` | 会话/信箱/租约计数、数据目录 |
| GET | `…/sessions?filter=root\|subagent` | 会话列表（含活性/体积） |
| GET | `…/directory` | **会话名录**（名字 + 简介 + id，由各会话自报） |
| GET | `…/claims` | **当前有效资源租约** |
| GET | `…/mail?to=<id>` | 信箱条目 |
| GET | `…/diagnose` | 只读诊断 findings |
| GET | `…/guard` | 写令牌（供**同源**面板使用） |
| POST | `…/mail` | 写操作：`send` / `decide` / `rescan` / `whoami` / `retry` / `delete` / `claim` / `release`（全部需鉴权） |

（`…` = `/dsh-harness-wbc`。全部端点仅服务回环地址。）

### 写操作必须过三重鉴权（评审 §2.3）

```
content-type: application/json      ← 强制浏览器发 CORS 预检（服务端不返回 CORS 头 ⇒ 预检失败）
x-wbc-token: <从 GET /guard 取>     ← 33+ 字节随机令牌，本机非浏览器进程也挡得住
Origin 非同源 ⇒ 403                  ← 浏览器策略未覆盖的场景
```

令牌落盘 `$DSH_HOME/harness-wbc/token`（0600）；**取不到令牌时写操作全部拒绝（fail closed）**。

### 写操作示例

```jsonc
// 登记/更新自己的身份：**自述、非认证**
// （HTTP 层不携带会话身份；白细胞只能校验该 id 存在并记录写入时间，不能证明写入者是谁）
{ "op": "whoami", "sessionId": "<你>", "yourName": "银龙奥卡-主线", "intro": "改 mod 卡牌与立绘", "status": "进行中" }

// 给别的会话递话（收件方在下一个步骤看到；带不可信边界标记）
{ "op": "send", "from": "<你>", "to": "<对方>", "kind": "info", "body": "把计划摘要发我" }
// 带文件引用（只传路径、不传内容 —— 零拷贝、天然可审计）
{ "op": "send", "from": "<你>", "to": "<对方>", "kind": "info", "body": "这几张卡面接手",
  "refs": ["D:\\AI\\AI实验室\\素材\\card-a.png"] }

// 需要授权的清理/写类请求（白名单 action）
{ "op": "send", "from": "<你>", "to": "<对方>", "kind": "request", "action": "archive-subagents", "body": "请求归档子代理残留" }
// 收件方裁决（只有它能裁决自己的请求）
{ "op": "decide", "id": "m0002", "approved": true, "decider": "<收件方自己>" }

// 资源租约：声明「我在改 X，别碰」，TTL 到期自动释放（写者死掉不等它）
{ "op": "claim", "resource": "repo:D:\\AI\\AI实验室\\杀戮尖塔2mod开发\\银龙奥卡", "holder": "<你>", "ttlSec": 900, "note": "改卡面" }
{ "op": "release", "resource": "<同上>", "holder": "<你>" }

// 立即重扫会话目录（面板「重扫会话」按钮用）
{ "op": "rescan" }

// 显式补投：把某条信件的唤醒记账清零并立刻再试一次（唤醒次数被缺陷烧掉时用）
{ "op": "retry", "id": "m0008" }

// 撤回一条**未投递**的信件（已投递的会被拒：收件方已看到，删本地记录不能撤回）
{ "op": "delete", "id": "m0011" }
```

### 发信必须先自报名号（强制）

`send` 会检查发件会话是否已 `whoami` 登记过名字；**没有名号一律拒绝**并给出指引。
理由（用户提出）：收件方只看到一串 `session-xxxx` id 时**认不出是谁**，
而每封信都去查 id → 名字是低效的。因此：

- 信件落库时把发件人名号**快照**进 `fromName`（历史信件保留当时的身份）；
- 信封头部展示为 `来自「<发件方自报名号>」（session-<发件方 id>）`（例：`来自「AI信箱」（session-4f42d732-…）`）；
- 未自报者会被拒：`发信前必须先自报名号：POST … {op:"whoami",…}`。

`action` 白名单：`archive-subagents` / `prune-session` / `disable-plugin` / `edit-config`。

## 关键实现事实（实测得来，别改错）

| 事实 | 来源 |
|---|---|
| `agent/pre-step` 入参是 `{ messages, turn, step, signal, agent }`，**没有 sessionId** | 读 `dsh-agent-loop` L911/L954 + 探针实测 |
| 会话身份在 **`arg.agent.id`** | `dsh-hook-probe` 实测报告 |
| 注入必须带 **`source: { kind: 'plugin:<包名>' }`**，否则 v4 判 corrupt | 官方 `dsh-session-format-v3-to-v4` 的 `source()` 原文 |
| 注入走 **`agent.inbox.prepend('next-step', msg)`**，不要改写 `decision.messages` | 官方 `dsh-agent-instructions` 范式 + 评审 §2.1 |
| 会话日志 = 多帧 zstd；**帧 0 是 header 单行（约 200 字节）** | 实测帧结构（据此把读头降到 64 KiB） |
| 客户端产物**绝不能含 import/export** | 本机 2026-09-30 事故：整个 web boot 失败 |
| 客户端 UI 必须走 **bundle 层**装配（`dsh.bundle.patch` + 进 bundles） | 注入器条目解析不到包，`clientPath` 恒 null |

## 客户端 UI 契约（2026-10-04 实测纠错，务必照抄）

官方组合脚本的真实形状：

```js
window.__ModuleLoader__.load({
  id: '<包名>',
  factory: (require) => {                       // ← 必须接收 require
    const react = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = react.createElement
    const inject = ['slots']
    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('<槽位名>', () => ctx.slots.register({
        name: '<槽位名>', id: '<包名>', order: 0,
      }, WbcAction)))
    }
    return { inject, apply }
  },
})
```

**本插件最初踩的坑（症状极具误导性）**：组件写成 `function () { return { render: () => DOM元素 } }`，
`register()` **照样返回 disposer**（看似成功），但渲染器**永远不会调用它**，面板永不出现。
正确形状是**第二参数传 React 组件**。

其他硬性事实：

| 事实 | 来源 |
|---|---|
| `factory` 必须接收 `require`；依赖经它取得 | 官方 `dsh-client-ui-settings-session-log` 等产物 |
| `StateDot` 的 props 是 **`state`**（`done`/`warning`/`ongoing`/`error`/`idle`），不是 `tone` | 读 primitives 实现 |
| `Modal({ open, onClose, title, closeLabel, children })` | 同上 |
| 请求头里写**字面量键**，别用计算属性 `[CONST]` | 契约测试需字面量比对跨端一致性 |
| 槽位 `conversation.session.header.actions` 里 `agent-team` 占 `order: -20`；本插件用 `-19` 排其右侧 | 读 `dsh-experimental-client-ui-agent-team` |

## 写操作的编码要求（另一会话 m0007 量化报告的结论）

**事故现象**：早期有信件与自报身份在落库后中文变成 `?` / `U+FFFD`。

**定位**（对等会话给出的量化对照，本节采纳其结论）：

| 组 | 内容 | 结果 |
|---|---|---|
| 损坏 | `m0001`（407 字，连续 18 个 `?` + 2 个 U+FFFD）、`m0002`（52 字，连续 18 个 `?`） | 13:13 创建 |
| 完好 | `m0003`（744 字中文）、`m0004`–`m0006` | 16:0x–16:18 创建 |
| 对照 | 该会话用 urllib **显式 UTF-8** 提交的回信与 `whoami` 自报 | **中文完好** |

⇒ 根因在**发送端**（提交了非 UTF-8 字节），不是读取/落库链路。当前服务端路径可正常处理中文。

**服务端加固**（即使根因在发送端，也不能静默落坏数据）：

| 防护 | 行为 |
|---|---|
| `charset` 白名单 | 非 `utf-8`/`utf8` 的 `content-type` → **415** |
| 严格 UTF-8 解码 | 按原始字节累积后用 `TextDecoder('utf-8', { fatal: true })`；非法字节 → **400** 并说明怎么改 |
| U+FFFD 纵深防御 | 正文出现替换字符（上游已损坏）→ 拒绝 |

发送端要求：`content-type: application/json; charset=utf-8`，正文以 UTF-8 编码。

## 自检

```powershell
node tests/verify-host.mjs      # 83 项：扫描/自报/投递/注入/授权/租约/refs/鉴权/唤醒/边界
node tests/verify-client.mjs    # 25 项：产物无 ESM、注册契约、官方组件与槽位、写路径带令牌、跨端前缀一致
node tests/verify-contract.mjs  # 18 项：宿主 / 客户端 / README 三者契约一致（抽取模式见 contract-patterns.json）
```

宿主与客户端的自检都必须在**源目录与装配位置**各跑一次，确保装进去的就是验过的。

> 契约测试的价值已验证：它第一次运行就抓到 README 漏记 `rescan` op（宿主声明了 6 个 op、文档只写了 5 个）。

> **自检的局限（已知）**：桩 ctx 自己实现了 `webServer.register` / `setInterval` / `systemPrompt`，
> 所以「真实服务是否可用」这类问题**只能靠真机验收**暴露 —— 2026-10-04 的 `timer` 缺失就是这样漏掉的。

## 自动唤醒（用户要求：信件收到的会话自动处理）

投递时会**主动唤醒**收件会话，让它当场处理信件，而不是无限期躺在信箱里。

**关键机制（读官方 `dsh-agent-loop` L800–814 得到）** —— 唤醒**不是** `agents.resume`：

```js
send(message, target, wakeup) { … if (wakeup) this.wakeDriver(wakingAfterAbort) }
followup(input) { this.send(input, "next-turn", true) }   // ← 入队 + 唤醒（本插件用这个）
steer(input)    { this.send(input, "next-step", true) }   // 唤醒并插入当前回合
inject(input)   { this.send(input, "next-step", false) }  // 只排队、不唤醒
```

`wakeDriver` 才是真正把回合跑起来的那一步。所以唤醒顺序是：

1. **先取已挂载的 agent**（`ctx.agents.get(sessionId)`）→ `followup(触发消息)`；
   桌面端宿主对会话持有写句柄，多数时候会话是活的，这条路径可靠。
2. 取不到才退回 `agents.resume()` —— 实测在本机会被拒：
   `session "…" is already owned by an active write handle`（`dsh-session-persistence`）。

**实测证据**（2026-10-04）：

```
info 已唤醒会话 session-ad312268…（followup 入队+唤醒；原因：mail m0006）
info 已向 session-ad312268… 注入 3 条跨会话消息     ← 收件方真的跑了一个回合
信箱: delivered 2 → 5，pending 1
```

### 防循环（用户要求）

| 护栏 | 值 | 理由 |
|---|---|---|
| 每条信最多唤醒次数 | 1（持久化在信上） | 用户要求「每条信只能触发一次」；写在信上而非内存，重启也不重复 |
| 转发链上限 `hop` | 4 | 切断「A 回 B、B 回 A」的无限往返 |
| 成功冷却 | 5 分钟 | 唤醒要花 token，不能被连续投递刷爆 |
| 失败冷却 | 1 分钟 | 失败常因「会话正被写入」，稍后即可恢复 |
| 唤醒消息 source | 与注入同规 | **否则会写坏会话日志**（本站第一次事故的成因），代码里有终检 |

唤醒失败**不静默**：写信上的 `wakeResult`、落 `wake-state.json`、并在 `GET /diagnose` 的 `wake` 项置 warn。

## 刻意不做的事（有理由，不是遗漏）

| 未做 | 理由 |
|---|---|
| **广播** | 评审意见：*「真有需要时用『名录遍历 + 逐条 send』就够；但不要给广播开一条无授权的路（会变成放大器）」*。 |
| **`refs` 的内容内联** | 只传路径不传内容（零拷贝、无大小上限、天然可审计）；内容读不读由收件方决定。 |

> 注：本插件早期版本**不做唤醒**，理由是「resume 授权只认父子关系」。该判断**不准确** ——
> 那是 `dsh-subagent` 的约束；`agents.resume` 与 `agent.followup` 走的是会话控制器，
> 跨根会话可用（只需会话头可读、且非子代理归属）。第 16 轮已按用户要求实现。

## 安装与启用

```powershell
# 装配（走 bundle 层；需修改 profile 清单，请先确认）
node "..\_tools\enable-theme-plugin.mjs" "$env:USERPROFILE\.dsh\profiles\desktop" `
     "<本插件目录>" "..\_tools\verify-profile.mjs" --apply
```

启用后**必须重启桌面端**（bundle 条目只在启动读清单时装配）。

## 数据文件（`$DSH_HOME/harness-wbc/`）

| 文件 | 内容 | 增长控制 |
|---|---|---|
| `mailbox.json` | 信箱条目 | 单会话 200 条配额，超出丢最旧 pending |
| `sessions.json` | 会话自报身份（名字/简介） | 由各会话自己维护 |
| `claims.json` | 资源租约 | TTL 到期自动回收 |
| `directory-state.json` | 名录节流状态（**按会话分桶**） | 超过「最小间隔 ×20」未更新即剪枝 |
| `token` | 写令牌（0600） | 固定长度 |
| `wbc.log` | 运行日志 | —— |
