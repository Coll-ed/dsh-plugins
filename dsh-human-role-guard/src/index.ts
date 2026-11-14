/**
 * @dsh-external/dsh-human-role-guard — 人类角色边界守卫
 * （用户 2026-10-15 明确要求："我只负责验收与兜底，别把我当牛马测试员"）
 *
 * 契约：用户只负责两件事 ——
 *   ① **验收**：对成品拍板（好用/不好用、要不要改）；
 *   ② **兜底**：只有他能做的（实机点开看效果、插硬件、以本人身份授权、只有他知道的信息）。
 * AI 不得把**自己就能完成**的工作推给用户（"你去跑一下""你验证一下"）。
 *
 * 两条腿（互不依赖，任一条失效另一条仍生效）：
 *   ① 全局 prompt 段（RULE_TEXT）：每个会话的每一轮都读到这份契约；
 *   ② pre-step 当场纠正：从本步骤的 messages 里识别派活话术，命中就 inject 一条纠正到下个步骤
 *      （走官方 `agent.inbox.prepend('next-step', …)`，与 AI信箱同一机制，不改内核）。
 *
 * 显式边界（不静默）：
 *   · 识别是**启发式**的：宁可漏报也不误报；同一会话两次纠正间隔 ≥ config.cooldownMs。
 *   · 拿不到 messages / inbox 时只记 warn 并放行（fail-open），绝不影响正常轮次。
 *   · `【需要你】` 标记过的授权请求**不算**越界（见 RULE_TEXT）。
 */
import type { Context } from 'cordis'
import z from 'schemastery'

export const name = '@dsh-external/dsh-human-role-guard'
export const inject = ['systemPrompt']

// ── 具名常量（每条写明来源/理由） ─────────────────────────────────────────
/** v4 会话格式要求消息带"生产者自有"的 source kind；单独的 'plugin' 是已退役写法（会判 corrupt）。 */
const SOURCE_KIND = 'plugin:' + name
/** prompt 段顺序：排在本机能力公告（信箱 240）之后，让边界规则成为最后读到的行为约束。 */
const SECTION_ORDER = 250
/** 每会话两次纠正的最小间隔：10 分钟 —— 够打断一次派活，又不会刷屏。 */
const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000
/** 只回看最近这么多条消息：派活话术必然出现在最近一次输出里，无需全量扫描。 */
const MESSAGES_SCANNED = 6
/** 短于这个长度的文本不参与判定：避免把一句「好的」误判成命令。 */
const MIN_SUSPECT_CHARS = 80

/**
 * 派活话术模式（启发式）。**单一来源**：要调只改这一处，别在别处再写一套。
 * 只覆盖"让用户去做 AI 自己能做的事"；带【需要你】的授权请求不算（由 RULE_TEXT 约定）。
 */
const OFFENSE_PATTERNS: readonly RegExp[] = [
  /你(去|来|先)(把|跑|点|执行|试|验证|确认|装|下载|打开|改|填|截图)/,
  /(麻烦|劳烦|请)你(去|先|自行)?(跑|点|执行|试|验证|确认|装|下载|打开)/,
  /需要你(去|先)?(跑|点|执行|试|验证|确认|手动)/,
  /你(自己)?(跑|点|执行|验证|确认)一下/,
]

/** 行为契约正文（**单一来源**：prompt 段与纠正消息引用同一份，避免两种说法不一致）。 */
const RULE_TEXT = [
  '【人类角色边界 · 本机硬规则】用户只负责两件事：',
  '① **验收** —— 对成品拍板（好用/不好用、要不要改）；',
  '② **兜底** —— 只有他能做的事（实机点开看效果、插硬件、以本人身份授权、给出只有他知道的信息）。',
  '',
  '**禁止**把你自己就能完成的工作推给用户。典型越界话术：',
  '「你去跑一下这个命令」「你去点一下这个按钮再告诉我」「你验证一下」「麻烦你手动改一下配置」。',
  '自己跑、自己看日志、自己复现、自己验证，把**结论与证据**交给用户拍板。',
  '',
  '确实只能由用户做时：必须用 **【需要你】** 开头，一句话说明"为什么 AI 做不到"，',
  '并给出最短操作步骤（一次只让他做一件事）。没有这个标记的"请你去…"，就是越界。',
].join('\n')

export interface Config {
  enabled: boolean
  cooldownMs: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  cooldownMs: z.number().default(DEFAULT_COOLDOWN_MS),
})

export function apply(ctx: Context, config: Config): void {
  const c = ctx as any
  /** 每会话最近一次纠正时间。进程内即可：重启后重新计数是安全方向（宁可少纠正）。 */
  const lastNudgeAt = new Map<string, number>()
  const stats = { hits: 0, nudged: 0, skippedByCooldown: 0 }
  let seq = 0

  const warn = (text: string): void => { c.logger?.warn?.('[human-role-guard] ' + text) }
  const info = (text: string): void => { c.logger?.info?.('[human-role-guard] ' + text) }

  /** 从任意形状的消息里尽力抽出纯文本；抽不到返回空串，调用方据此 fail-open。 */
  const textOf = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.map(textOf).join('')
    if (value !== null && typeof value === 'object') {
      const rec = value as Record<string, unknown>
      if (typeof rec.text === 'string') return rec.text
      if (rec.content !== undefined) return textOf(rec.content)
    }
    return ''
  }

  ctx.effect(() => c.systemPrompt.section({
    name: 'plugin:human-role-guard',
    order: SECTION_ORDER,
    text: RULE_TEXT + (config.enabled ? '' : '\n（本插件当前已停用：pre-step 纠正不会触发。）'),
  }), 'human-role-guard: prompt section')

  c.on('agent/pre-step', async (arg: any, next: () => Promise<any>) => {
    const decision = await next()
    if (!config.enabled) return decision
    try {
      const agent = arg?.agent
      const sessionId = String(agent?.id ?? agent?.session?.id ?? 'unknown')
      const messages: unknown[] = Array.isArray(arg?.messages) ? arg.messages : []
      const tail = messages.slice(-MESSAGES_SCANNED).map(textOf).join('\n')
      if (tail.length < MIN_SUSPECT_CHARS) return decision
      const hit = OFFENSE_PATTERNS.find((re) => re.test(tail))
      if (hit === undefined) return decision
      stats.hits += 1
      const now = Date.now()
      if (now - (lastNudgeAt.get(sessionId) ?? 0) < config.cooldownMs) {
        stats.skippedByCooldown += 1
        return decision
      }
      const inbox = agent?.inbox
      if (inbox === undefined || typeof inbox.prepend !== 'function') {
        warn('命中派活话术但 agent.inbox 不可用，跳过纠正（会话 ' + sessionId + '）')
        return decision
      }
      inbox.prepend('next-step', {
        id: SOURCE_KIND + '-nudge-' + String(++seq) + '-' + String(now),
        role: 'user',
        content: [{
          type: 'text',
          text: RULE_TEXT + '\n\n（你上一条输出里出现了把工作推给用户的措辞。'
            + '除非它带【需要你】标记并说明了 AI 为何做不到，否则请你自己做完，把结论与证据交给用户拍板。）',
        }],
        source: { kind: SOURCE_KIND },
      })
      lastNudgeAt.set(sessionId, now)
      stats.nudged += 1
      info('已纠正越界派活：会话 ' + sessionId + '（命中 ' + String(hit) + '），累计 ' + stats.nudged + ' 次')
    } catch (error) {
      warn('pre-step 检查失败（已放行，不影响本轮）：' + String(error))
    }
    return decision
  }, { prepend: true })

  info('已启动：prompt 契约 + pre-step 纠正' + (config.enabled ? '' : '（已停用）'))
  // 供人工/程序查询的只读状态（验收用）：挂在 ctx 上，避免为一个数字加一个工具项。
  c.set?.('humanRoleGuardStats', () => ({ ...stats, cooldownMs: config.cooldownMs, enabled: config.enabled }))
}
