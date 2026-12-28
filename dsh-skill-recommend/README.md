# dsh-skill-recommend —— skill 推荐（模型调工具触发，之后全自动）

## 解决什么

DSH 自带的 skill 目录是**一次性**通知：会话开头注入一条 `<available_skills>`，之后只在集合变化时才重发，**不会周期性提醒**。所以模型经常忘了自己可以用 skill。

这个插件给模型一个**工具** `recommend_skill`：用户说"用 skill / 按某个流程做"但没指明是哪个时，模型调它 → 它在后台跑一次独立路由 → 返回该加载哪个 skill → 模型接着用 `skill` 工具加载。**用户不用记任何命令。**

## 为什么是「独立的一轮」

那轮调用**不吃 DSH 的 system prompt**，它有自己的 system（`技能路由器`），只吃三样东西：

1. 模型传来的 `task`（省略则取最近几条对话）
2. 插件内置的 skill 清单（`name: when`）
3. 一句「只输出 JSON」的硬约束

好处：

- 不污染主上下文（主模型只看到工具结果里那几行建议）；
- 用 `reasoningEffort: 'low'` + 400 输出上限，成本远低于主轮；
- 路由规则可以随便写，不用迁就主提示词的风格。

## 流程（两步形态）

**主路径：工具**

```
用户："用 skill 把这个做成能讲的 PPT"
   ↓ 模型读到常驻指针「十二、skill 推荐」，或直接就调用
recommend_skill({ task: "..." })        ← 工具
   ↓ 内部：一次独立 low 轮（system=路由器 / user=任务+清单）
   ↓ 只回 JSON：{"picks":[{"name","why"}]}
校验名字（必须在清单里、且模型可调用）→ 渲染成工具结果
   ↓ 同一轮内继续思考
模型用 skill 工具加载 guizang-ppt-skill → 干活
```

工具路径**不需要 followup**：工具结果回到模型，它自己接着想，这就是"再一次 DSH 思考请求"。

**兜底：斜杠命令**

模型没调工具、而你想强制跑一次时用 `/skill-recommend <要做的事>`。命令按设计**不产生模型消息**，所以它靠 `agent.followup()` 把建议注入**下一轮**。没有推荐时不注入（不白开一轮）。

## 配置（patch 层，全部可选）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后命令直接返回错误 |
| `provider` | `deepseek-official` | 路由提供方，必须与 model 成对 |
| `model` | `deepseek-flash` | 跑 low 轮的模型 |
| `reasoningEffort` | `low` | 推理强度 |
| `maxTokens` | `400` | 输出上限（**防截断调这里**） |
| `timeoutMs` | `8000` | 超时即放弃，不影响主流程 |

## 内置清单 `lib/skills.json`

由 `tools/gen-skills.mjs` 从本机 SKILL.md **只读**生成：

```text
node tools/gen-skills.mjs           # 重新生成
node tools/gen-skills.mjs --check   # 只报告差异
```

- `when` 字段有两个来源，生成时打印统计：
  - **覆盖表**（`tools/when-overrides.json`，手工策展）——**优先级最高**，重跑生成不会丢；
  - 自动提取：从 description 里抽「当…时使用 / Use when / 用于」的分句，抽不到退回前 90 字。
- 每条带 `whenSource: override | derived`，方便核对哪条是手写的。
- 覆盖表里若留着已经不存在的 skill，脚本会告警（避免静默失效）。
- `disabled: true` 的 skill（`disable-model-invocation: true`）**不参与推荐** —— 它们只能 `/name` 调用，推荐了模型会报错。

**为什么不直接读 `ctx.skills.snapshot()`**：那会让行为随 provider 注册顺序漂移，而且本机 43 个 skill 里 **0 个**声明了 `whenToUse`（官方有这个字段但没人写），只能自己策展。

## 诊断

注册成败记在 `$DSH_HOME/dsh-skill-recommend/register.log`（成功也记，含第几次尝试）。热重载时工具名会跟旧 fiber 撞名，注册器最多重试 20 × 250 ms；超时或真错误都会落这一行，不会再静默。

## 已知限制

- **命令完成后是「新的一轮」**：命令按设计不产生模型消息（`dsh-commands` README 原话），所以要靠 `followup` 把建议塞回会话。用户会看到两段：命令结算 + 模型的新回答。
- **不自动触发**：这是刻意的。每轮跑一次 low 轮 = 每轮多一次往返和一次扣费，不值。
- **不注册 web 路由**：所以本插件可以热重载，不会撞 `duplicate prefix route`。
- 推荐质量取决于 `skills.json` 的 `when` 字段质量，抽得不好的条目会污染判断。

## 仓库

<!-- TODO: 建库后填这里，例如 https://github.com/<you>/dsh-skill-recommend -->

## 许可

MIT
