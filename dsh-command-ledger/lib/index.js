/**
 * dsh-command-ledger —— `/ledger` 指令：把会话里已定版的变量整合成台账。
 *
 * 职责单一（与 `/compact` 分工）：
 *   · `/ledger` = **定档**：抽出所有已定版数值 → 一行 `来源:键 = 值 | 出处` → 追加进台账文件；
 *   · `/compact` = **清上下文**：官方压缩，照旧。
 *
 * 为什么是"指令 + 注入提示词"而不是插件自己算：
 *   抽取数值要靠模型理解上下文；插件只负责把**固定的抽取规程**塞给 agent，让它在本回合完成。
 *
 * 依赖面：只用宿主服务 + node 标准库，**不 import 任何 @deepseek-ai/* 包**
 * （本机 profile 插件解析不到 asar 内的官方包，2026-10-24 已实测确认）。
 */

export const name = 'command-ledger'

/** 只依赖命令注册表；提示词通过 invocation.agent 注入，不需要额外服务。 */
export const inject = ['commands']

/** 指令名（用户输入 `/ledger`）。 */
const COMMAND_NAME = 'ledger'
/** 指令定义 id（官方用 CommandDefinitionId(...) 包一层；运行时就是字符串）。 */
const DEFINITION_ID = 'dsh-command-ledger'

/** 台账文件名（相对 DSH_HOME）；纯文本，一行一条。 */
const LEDGER_FILE = 'ctxledger.txt'

/**
 * 注入给 agent 的抽取规程。
 * 与 _tmp-inspect/prompt-ledger.md 的 SYSTEM 段保持一致（单一来源：改这里就够）。
 */
const LEDGER_INSTRUCTION = [
  '【/ledger · 变量定档】请现在执行一次"台账整理"，只做这一件事：',
  '',
  '1) 扫描本会话已发生的全部内容，找出**所有已经定版的精确数值/枚举配置**',
  '   （数字、布尔、枚举、精确标识符；含取值范围、步长、阈值、版本号、路径常量）。',
  '2) 同一键出现过多次的，**只保留最后一次定版值**（被推翻的不写）。',
  '3) 每条写成一行，格式严格为：',
  '   <来源> : <键> = <值> | <出处>',
  '   · <来源>：文件路径 / 配置路径 / 模块名，粒度到可 grep；',
  '   · <键>：变量名或配置键，原样，不翻译；',
  '   · <值>：最终定版值，保留原始写法（如 320、-0.585、true、"hard"）；',
  '   · <出处>：这一版在哪一步定的（消息序号 / 命令 / 文档链接 / 用户裁定）。',
  '4) **不写理由、不写过程、不写代码片段**（"为什么"属于摘要的事）。',
  '5) 写进 `' + '<DSH_HOME>/' + LEDGER_FILE + '`：',
  '   · 文件不存在就新建；已存在则按"同键覆盖"合并（先读、替换同键行、再写回）；',
  '   · 只保留 `key = value` 语义行，不写标题、不写解释。',
  '6) 完成后只回一句：「台账已更新，共 N 条（新增 a / 覆盖 b）」。',
  '',
  '做完这一步就停下，不要顺手压缩上下文 —— 清理上下文由 `/compact` 负责。',
].join('\n')

/** 把提示词塞进 agent 的下一步输入（与信箱同款机制：inbox.prepend）。 */
function injectPrompt(agent, text) {
  const inbox = agent?.inbox
  if (inbox === undefined || typeof inbox.prepend !== 'function') {
    // 边界显式：拿不到 inbox 就报错，不静默当成功。
    throw new Error('当前 agent 不支持 inbox.prepend，无法注入台账规程')
  }
  inbox.prepend('next-step', {
    id: 'dsh-command-ledger-' + String(Date.now()),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-command-ledger' },
  })
}

/** 指令处理：不接受参数；成功即"已把规程交给本回合"。 */
async function handleLedger(invocation) {
  if (typeof invocation.rawInput === 'string' && invocation.rawInput.trim().length > 0) {
    return { kind: 'error', text: '用法：/ledger（不接受参数）' }
  }
  injectPrompt(invocation.agent, LEDGER_INSTRUCTION)
  return {
    kind: 'success',
    text: '已下发台账规程：本回合会整合已定版变量写入台账。完成后可用 /compact 清理上下文。',
  }
}

/** 插件入口：注册 `/ledger`。 */
export function apply(ctx) {
  ctx.effect(function* () {
    yield ctx.commands.register({
      definitionId: DEFINITION_ID,
      name: COMMAND_NAME,
      description: '台账 · 把已定版变量整合定档（来源:键 = 值 | 出处）',
      handler: handleLedger,
    })
  }, 'command-ledger lifecycle')
}
