# @dsh-external/dsh-injection-guard —— 会话日志注入守卫（兜底）

给「插件往会话里注入消息」这件事加一层**落库兜底**：注入口径不合官方要求时自动补齐字段，
使会话日志不会因为插件注入而变成 corrupt（表现为会话打不开 / resume failed）。

## 为什么需要（2026-10-04 实测事故）

插件在 `agent/pre-step` 里往 `decision.messages` 追加的消息，会被 agent loop 落库：

```js
// 官方 dsh-agent-loop/lib/index.js:1061
if (firstAttempt) for (const message of decision.messages)
  this.session.append("user/message", message, { surfaceOp: "append" });
```

`session.append` 只校验事件信封，**不校验 message 形状**，所以坏消息能安然落库；
等到下次读盘（resume / 打开会话）才被两层校验拒绝：

| 层 | 位置 | 报错 |
|---|---|---|
| 格式层 | `dsh-session-format-v3-to-v4` message-sources | `format v4 message requires a producer-owned source kind` |
| 会话层 | `dsh-session` `assertMessageEventShape` | `session event at seq N lacks an identified message` |

两层都要求 message 具备：`id` 非空字符串、`role` 与事件类型匹配、`source` 是对象且 `kind` 非空且 `≠ 'plugin'`、`content` 是数组。

## 做法（为什么不靠钩子排序）

`ctx.on(..., { prepend: true })` 的语义是**最后注册者最外层**，所以想靠 pre-step 钩子排序去堵是不可靠的：
谁后加载谁在外层，先注册的守卫看不见后加载的插件追加的消息。

本插件改为**包装该 agent 的 `session.append`**，在真正落库那一刻拦截 `type === 'user/message'`：

- 与插件注册顺序**完全无关**（后加载的插件照样被拦）
- 只补字段：`id` / `source`（含 `kind:'plugin'` 退役包装 → `plugin:<名字>`）/ `role` / `content`
- 不改内容、不丢内容、**不删事件**（v4 要求 `event.seq` 与下标零序稠密一致，删事件同样会 corrupt）
- 全程 fail-open：任何异常都原样放行并记 `warn` 日志，绝不阻断 agent loop

## 配置

```jsonc
{
  "enabled": true,
  "defaultSourceKind": "plugin:unattributed-injection", // 无法判断生产者时使用的 kind
  "endpointEnabled": true                               // 只读观测端点，关掉也能工作
}
```

## 自检与观测

```powershell
node tests/verify-host.mjs          # 33 项：纯函数 + 落库拦截 + this 绑定 + 透传 + 端点 + fail-open
```

只读观测端点（仅回环地址）：`GET /dsh-injection-guard/status`
→ `{ ok, armed, normalized, byField, lastAt, lastText }`

## 已知边界（别误以为它能做更多）

1. **不能阻止注入内容进入本轮请求**：模型仍会看到注入文本，本插件只保证**落库后日志合法、会话打得开**。
   要做到连内容都不出现，只能改注入方（本插件刻意不碰任何注入方）。
2. 非对象的消息（如字符串）无法补字段，只能显式告警后原样放行。
3. 它依赖 `session.append(type, data, ...opts)` 的签名（官方 `dsh-session/lib/index.js:1441`）；
   harness 若改签名需重新验证。
4. 历史已损坏的日志不会被它修复 —— 那是 `../../.dsh-tools/migrate-v4-sources.mjs` 的职责。
