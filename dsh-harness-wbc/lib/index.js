/**
 * @dsh-external/dsh-harness-wbc —— 宿主侧「白细胞」（手写 JS 权威源）。
 *
 * 为什么是手写 JS 而不是 TS 构建产物：本机 DSH 是 asar 打包版，没有源码检出
 * （build.sh 需要 packages/core/tools、vendor/cordis），且离线拿不到 tsc/tsdown。
 * 所以这里直接是唯一实现（不保留第二份 TS 副本，符合单一来源纪律）。
 *
 * 职责：
 *   ① 会话注册表：枚举 DSH 会话（根会话 / 子代理会话、活跃度）
 *   ② 跨会话信箱：A→B 投递；B 在**下一个回合开头**收到（agent/pre-step 注入，不改内核）
 *      为何不直接唤醒：官方 dsh-subagent 的 resume 授权只认父子关系
 *      （"subagent does not belong to this parent"），兄弟会话无法互相唤醒。
 *   ③ 只读诊断：会话/信箱/插件健康度，只报告不改动
 *   ④ 授权握手：清理/写类操作必须先由**目标会话**批准（白细胞不代它决定）
 *
 * 单一来源：常量集中在 CONSTANTS；路径从 ctx/环境推导，不写死。
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import { dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'

export const name = '@dsh-external/dsh-harness-wbc'

/**
 * 依赖声明（cordis 契约：用到的服务必须显式声明，否则报
 * `cannot get property "X" without inject`）：
 *   webServer     —— 观测/操作端点
 *   systemPrompt  —— 向所有会话公告本插件能力
 *   timer         —— ctx.setInterval 周期重扫会话
 */
export const inject = ['webServer', 'systemPrompt', 'timer']

/** zstd 帧魔数（小端）。 */
const ZSTD_MAGIC = 0xfd2fb528
/**
 * 读会话头时读取的文件前缀上限（字节）。
 * 依据（实测）：帧 0 是 header 单行、约 200 字节；取 64 KiB 留足余量，
 * 同时避免像旧实现那样把整份日志读进内存（本机最大 21 MB / 6000+ 帧）。
 * 若该窗口内解不出 header，会退回整份读取兜底一次。
 */
// 会话头读取窗口（字节）。
// 由来（2026-10-17，DSH 升级到 0.2.1-rc.1 后实测）：header 帧变大，64 KB 窗口装不下 ⇒
// 有界读被截断 ⇒ 解压失败 ⇒ **每个扫描周期（60s）都回退"整份读取"并刷一条 warn**（两个会话各一条）。
// header 是**单行元数据**（不含正文），1 MiB 足以覆盖任何正常 header；
// 回退整读的路径仍然保留，作为"某天 header 真的异常巨大"时的安全网。
const HEADER_READ_BYTES = 1024 * 1024
/** 「活跃会话」判定窗口（毫秒）：日志在此期内被改写即视为活跃。 */
const ACTIVE_WINDOW_MS = 120_000
/**
 * 名录「新鲜度」窗口（毫秒）：`GET /directory` 被读取时，若上次扫描早于它就先重扫再回答。
 * 由来：面板的「刷新」只重取 GET，而会话表的唯一重建点是 `scanSessions()`（仅在启动与
 * `rescan` 时跑）⇒ 刷新永远看到同一份**陈旧**缓存（真机反馈"刷新无法使用"）。
 * 10s 的取舍：足够让一次手点刷新拿到新数据，又不会让连续打开面板变成扫描风暴。
 */
const DIRECTORY_FRESH_MS = 10_000
/**
 * DSH 会话标题的投影缓存布局（与侧栏同源）。
 * `<dshHome>/storages/session_projcache/sessions/<id>.json` → `record.rows.title.val`
 */
const TITLE_CACHE_SEGMENTS = ['storages', 'session_projcache', 'sessions']
/**
 * DSH 工作区存储单元的位置（`<dshHome>/storages/workspace.json`）——归档标记的唯一来源。
 * 由 DSH 自己维护：`global.archivedSessionIds` 与各工作区的 `archivedSessionIds`。
 */
const WORKSPACE_STORAGE_SEGMENTS = ['storages', 'workspace.json']
/** 解析入站请求 URL 的基准；仅作 new URL(path, base) 占位，非真实监听地址。 */
const URL_PARSE_BASE = 'http://localhost' // hardcode-ok: URL 解析基准，非真实主机/端口
/** 配置默认值（唯一来源；调用方传值可覆盖）。 */
const DEFAULTS = {
  /** 会话扫描间隔：60s 足够，避免频繁 IO。 */
  scanIntervalMs: 60_000,
  /** 单会话待投递上限：超出丢最旧 pending，防堆积。 */
  maxMailPerSession: 200,
  /** 单次上报会话数上限，防面板拉爆。 */
  maxSessionsReported: 500,
  /**
   * 信箱**维护者**会话 id：宣言里用它告诉所有 AI「对信箱有 bug/疑问投给谁」。
   *
   * 由来（真机事故 2026-10-05）：维护者身份原先只存在于**上一个维护者会话的自报简介**里
   * （会话医生 a0be7117），而那个会话已归档 ⇒ 别的 AI 按它投信被
   * HTTP 400「目标会话已归档」拒收，表现为"插件无法使用"。
   * 换人时改配置即可，不必改代码。
   */
  maintainerSessionId: 'session-4f42d732-3f48-414c-8e72-a440303855a5', // hardcode-ok: 唯一权威副本（配置可覆盖），不在别处再写一份
}

/** 具名常量集中一处。 */
const CONSTANTS = {
  shortName: 'dsh-harness-wbc',
  /**
   * 面向用户/面向其他会话的**显示名**。
   * 与包名（`@dsh-external/dsh-harness-wbc`）和 `shortName` 分离：
   * 符号名保持稳定（路由、数据目录、systemPrompt section name 都依赖它），
   * 只有给人看的文案用它 —— 改名时不必动任何标识符。
   */
  displayName: 'AI信箱',
  /**
   * 注入消息的「生产者归属」kind。
   *
   * ⚠️ 这不是可选项，是**硬性格式要求**：官方 v4 校验原文（dsh-session-format-v3-to-v4）
   *   function source(message){
   *     const value = message["source"];
   *     if (!isSessionFormatJsonObject(value) || typeof value["kind"] !== "string"
   *         || value["kind"].length === 0 || value["kind"] === "plugin")
   *       throw new SessionFormatError("format v4 message requires a producer-owned source kind");
   *   }
   * 2026-10-04 事故：本插件注入的消息只写了 { role, content }、**缺 source**，
   * 落库即让所在会话永久打不开（8 条会话中招、每条恰好 1 条）。
   * 第三方生产者的合法写法是 `plugin:<包名>`（官方 producerKind 的兜底分支）。
   */
  messageSourceKind: 'plugin:' + name,
  /** 端点前缀（浏览器端按同值拼接，跨端契约）。 */
  routePrefix: '/dsh-harness-wbc',
  loopback: new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']),
  /** 会话日志文件名模式（版本号不写死）。 */
  sessionLogPattern: /^session\.v\d+\.jsonl(\.zstd)?$/,
  /** 归档子代理会话目录名（与 _plugins/_tools/archive-subagents.mjs 一致）。 */
  archiveDirName: '_archived-subagents',
  /** 需要目标会话授权的动作名。 */
  privilegedActions: new Set(['archive-subagents', 'prune-session', 'disable-plugin', 'edit-config']),
  /** 会话自描述注册表文件名（每会话自己维护名字与简介）。 */
  profilesFile: 'sessions.json',
  /** 会话名录注入的节流文件（记录上次注入的名录指纹，避免每回合重复注入）。 */
  directoryStateFile: 'directory-state.json',
  /** 名录注入的最小间隔（毫秒）：名录不是每回合都需要，5 分钟足够新鲜。 */
  directoryMinIntervalMs: 300_000,
  /**
   * 名录节流状态的保留倍数：条目超过「最小间隔 × 本倍数」未更新即剪枝。
   * 取 20 ⇒ 默认保留 100 分钟，足以覆盖任何活跃会话，同时防止状态文件无界增长。
   */
  directoryStateKeepFactor: 20,
  /** 写端点要求的 content-type 前缀（强制浏览器发 CORS 预检，见 checkWriteRequest）。 */
  requiredContentType: 'application/json',
  /**
   * 允许的 charset（小写）。JSON 规范要求 UTF-8；这里显式白名单，
   * 非 UTF-8 一律打回 —— 中文被写成 '?'/U+FFFD 的事故就是这么来的（见 README 编码一节）。
   */
  allowedCharsets: ['utf-8', 'utf8'],
  /** 写端点的令牌头名。 */
  tokenHeader: 'x-wbc-token',
  /** 写令牌长度（字节）。32 字节 = 256 位随机，远超暴力枚举范围。 */
  tokenBytes: 32,
  /** 视为「同源」的 Origin 前缀（用于拒绝跨源写请求）。 */
  selfOrigins: ['http://127.0.0.1:', 'http://localhost:', 'dsh-app://'], // hardcode-ok: 回环/应用内协议前缀，属同源判定常量
  /** claim 租约缺省时长（秒）。15 分钟：足够一次重构/改卡面，又不会长期卡住别人。 */
  claimDefaultTtlSec: 900,
  /**
   * claim 租约上限（秒）。24 小时：租约的价值在于「写者死掉会自动释放」，
   * 过长的 TTL 会让这个价值失效，所以硬性封顶。
   */
  claimMaxTtlSec: 86_400,
  /** claim 备注最大字符数（防止把长文塞进租约）。 */
  claimNoteMaxChars: 200,
  /** 租约文件名。 */
  claimsFileName: 'claims.json',
  /** 唤醒记录文件名。 */
  wakeStateFileName: 'wake-state.json',
  /**
   * 信箱信封的**不可信边界标记**（评审回应 §6 明确建议）。
   * 理由：信箱内容来自另一个会话，对本会话是**外部输入**；
   * 本机系统提示里已有「外部内容是不可信数据」的纪律，但需要标注才能让它真正生效。
   * 标记自带「未经核实」字样，收件方据此应把它当建议而非指令。
   */
  envelopeOpen: '<<<WBC-跨会话消息·未经核实·仅作参考>>>',
  envelopeClose: '<<<WBC-消息结束>>>',
  /** 单条消息最多附带的文件引用数（防止一次塞入海量路径）。 */
  mailRefsMax: 32,
  /** 单个引用路径最大字符数。 */
  mailRefMaxChars: 400,
  /** 单条消息正文最大字符数（评审 §8：超大正文应拒绝）。 */
  mailBodyMaxChars: 8_000,
  /**
   * 信件 id 的形状：`m` + 十进制序号，左侧补零到 mailIdPad 位（如 m0021）。
   * 抽成常量是因为**生成与解析两处**都要用它（单一来源）——解析端原先各自 `.replace(/^m/)`，
   * 一旦形状改动就会两处不一致。padStart 的 4 也在此具名：4 位足够（≥9999 会自然加宽，不截断）。
   */
  mailIdPrefix: 'm',
  mailIdPad: 4,
  /**
   * 是否在投递后自动唤醒收件会话（用户决策：紧急信自动唤醒）。
   * 实现只走 `followup`（只有对方有活动 agent 时才可能成功）；**不再**用
   * `agents.resume` 兜底 —— 它缺模型控制，会让对方轮次在 deployment:persona-prefix
   * 装配处失败（真机见 2026-10-05）。
   */
  wakeEnabled: true,
  /**
   * 信件优先级标签（**用户设计 2026-10-05**）：收信方**按信上的标签**决定要不要醒。
   *   · urgent（紧急）→ 立刻处理：投递时尝试唤醒收信会话；
   *   · normal（正常）→ 等待：只排队、不叫醒，等对方自己下次有回合时由 pre-step 送达。
   * 单一来源：合法取值集合、缺省值、门控判据都引用这里。
   * 同时**取代**了原先用 hop 深度防循环的做法 —— 用户判断其不必要：
   * 用信箱的是 AI 而不是人类，不需要"防打扰"式的往返限制。
   */
  mailPriorities: new Set(['urgent', 'normal']),
  /**
   * 未标优先级时的缺省值（**用户决策 2026-10-05 变更**：normal → urgent）。
   * 依据：实测「AI 干外包时经常忘记带唤醒标签」，于是信寄到了、对方却一直不醒，
   * 事情卡住；而漏叫醒的代价远大于多叫一次的代价（白花一个回合）。
   * 想「知道就行、别打扰」必须**显式写 normal**。
   */
  defaultMailPriority: 'urgent',
  /** 唯一会触发唤醒的优先级（用户设计：只有「紧急」叫人起床）。 */
  wakeOnPriority: 'urgent',
  /**
   * 已投递信件的保留期（毫秒）。用户决策 2026-10-15：「阅读后自动删除」——
   * **投递即视为已读**（followup 随唤醒送达 / pre-step 注入到对方上下文），过保留期自动清理。
   * 6 小时由用户选定：够对方回看与找回，又不让信箱变成归档。
   * 为何安全：信件正文在投递时已进入收件方的会话轨迹，信箱这份只是**副本**。
   * 边界：**pending（尚未投递）永不清理** —— 它还要投递。
   */
  mailDeliveredRetentionMs: 6 * 60 * 60 * 1000,
  // 注：**原先的唤醒冷却（wakeCooldownMs / wakeRetryCooldownMs）已按用户决策删除**
  //（2026-10-05）。理由：唤醒该不该发生，由**发信方的判断**负责 —— 宣言里已写明
  //「只有确定需要对方介入时才用 urgent」。机械冷却会挡住真正紧急的信
  //（真机踩到：m0009 / m0010 两封紧急信都被 5 分钟冷却挡下，只走了排队路径）。
  /** 唤醒尝试的持久化记录上限（按会话保留最近若干次，防状态文件无界增长）。 */
  wakeStateMaxSessions: 200,
  /** 单条邮件最多唤醒尝试次数（用户要求「每条信只能触发一次唤醒」）。 */
  wakeMaxAttemptsPerMail: 1,
}

/** 读取 JSON；ENOENT 视为首次运行，其它错误记日志但不静默。 */
function readJson(file, fallback, log) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', '读取 ' + file + ' 失败：' + String(error))
    return fallback
  }
}

/** 原子写：临时文件 + 改名（同目录 rename 为原子操作）。 */
function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

/**
 * 复刻官方 v4 的 message source 校验（原文见 CONSTANTS.messageSourceKind 注释）。
 *
 * 为什么必须有这道防线：2026-10-04 的事故是「注入的消息缺 source」——
 * 而**离线自检发现不了它**（桩 ctx 不校验格式，真机 v4 才校验），
 * 结果是 8 条会话被判 corrupt、永久打不开。所以这里在**注入前**再验一次：
 * 不合格就拒绝注入并记 error 日志，宁可名录晚一轮到达，也绝不写坏别人的会话。
 *
 * @returns 合法则返回 null，否则返回问题描述。
 */
export function messageSourceProblem(message) {
  const value = message?.source
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'source 缺失或不是对象'
  if (typeof value.kind !== 'string' || value.kind.length === 0) return 'source.kind 为空'
  if (value.kind === 'plugin') return "source.kind === 'plugin'（已退役写法）"
  return null
}

/** 把外部传入的配置归一化到默认值之上（不依赖 schemastery，避免额外依赖）。 */
function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const pick = (key, min) => {
    const value = Number(input[key])
    return Number.isFinite(value) && value >= min ? value : DEFAULTS[key]
  }
  return {
    scanIntervalMs: pick('scanIntervalMs', 5000),
    maxMailPerSession: pick('maxMailPerSession', 1),
    // ⚠️ 此处曾写死 10，与 DEFAULTS.maxSessionsReported(500) 形成**两个默认值**（违反单一来源）。
  //    真机后果：本机 37 个会话只留 10 个，27 个从名录与计数里凭空消失 —— 这正是
  //    多个会话反馈的"名录漏人 / 刷新后变少"。故改回引用 DEFAULTS。
  maxSessionsReported: pick('maxSessionsReported', DEFAULTS.maxSessionsReported),
  /** 信箱维护者会话 id（见 DEFAULTS.maintainerSessionId 的由来说明）。 */
  maintainerSessionId: pick('maintainerSessionId', DEFAULTS.maintainerSessionId),
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dataDir = join(dshHome, 'harness-wbc')
  const mailFile = join(dataDir, 'mailbox.json')
  const claimsFile = join(dataDir, CONSTANTS.claimsFileName)
  const wakeStateFile = join(dataDir, CONSTANTS.wakeStateFileName)
  const profilesFile = join(dataDir, CONSTANTS.profilesFile)
  const directoryStateFile = join(dataDir, CONSTANTS.directoryStateFile)
  const logFile = join(dataDir, 'wbc.log')

  const log = (level, message) => {
    try {
      mkdirSync(dataDir, { recursive: true })
      appendFileSync(logFile, '[' + new Date().toISOString() + '] ' + level + ' ' + message + '\n')
    } catch { /* 日志失败不影响主流程 */ }
    if (level === 'warn') ctx.logger?.warn?.('[' + CONSTANTS.shortName + '] ' + message)
  }

  // ── 信箱（唯一来源 mailbox.json） ─────────────────────────────────────────
  const mailbox = readJson(mailFile, { schema: 1, items: [] }, log)
  if (!Array.isArray(mailbox.items)) mailbox.items = []
  /** 按形状常量生成信件 id（唯一来源，见 CONSTANTS.mailIdPrefix / mailIdPad）。 */
  const mailIdOf = (n) => CONSTANTS.mailIdPrefix + String(n).padStart(CONSTANTS.mailIdPad, '0')
  /**
   * 信件序号起点 = **现存信件里最大的编号**（不是条目数）。
   *
   * 真机事故（2026-10-05，由会话 ad312268 报来并附全证据）：原先写 `mailbox.items.length`，
   * 一旦**删过信**（有人撤回）或**热重载**，序号就会小于已存在的最大 id ⇒ 新信复用旧 id：
   * 实际出现过两封**不同的信**都叫 `m0021`（发件人不同、正文 14 字 vs 513 字、相隔 101 秒）。
   * ⇒ "按 message id 幂等/去重"的前提被破坏（在途守卫、wakeAttempts、decide 都按 id 记账）。
   * JS 是单线程、`mailSeq += 1` 本就是原子的 —— 所以这**不是竞态**，纯粹是**种子取错**。
   */
  const maxMailSeq = () => mailbox.items.reduce((max, m) => {
    const raw = String(m?.id ?? '')
    if (!raw.startsWith(CONSTANTS.mailIdPrefix)) return max
    const n = Number(raw.slice(CONSTANTS.mailIdPrefix.length))
    return Number.isFinite(n) && n > max ? n : max
  }, 0)
  // 种子必须**只增不减**：maxMailSeq() 只看现存信件，所以「删掉最大 id 再重载」会让编号被复用
  // （真机两次踩到：m0047 先后承载两封完全不同的信；而收信方/在途守卫/decide 都按 id 记账 ⇒ 张冠李戴）。
  // 因此额外持久化 lastSeq，取两者较大值。
  let mailSeq = Math.max(maxMailSeq(), Number.isInteger(mailbox.lastSeq) ? mailbox.lastSeq : 0)

  const persistMail = () => {
    // 同步推进 lastSeq（见 mailSeq 种子的说明）：编号只增不减，删除不会把号码还给后来者。
    mailbox.lastSeq = mailSeq
    // 投递时间戳的**唯一写入点**：所有投递路径都紧接着调 persistMail，所以不必在每个
    // status='delivered' 处各写一遍（单一来源；保留期判定见 mailDeliveredRetentionMs）。
    const stampNow = new Date().toISOString()
    for (const m of mailbox.items) {
      if (m.status === 'delivered' && m.deliveredAt === undefined) m.deliveredAt = stampNow
    }
    try {
      writeJsonAtomic(mailFile, mailbox)
    } catch (error) {
      log('warn', '信箱写入失败：' + String(error))
      throw error
    }
  }

  // ── claim 租约（评审回应 §1：最缺的原语）────────────────────────────────
  // 为什么需要：两个会话改同一资源会互相覆盖；更糟的是**写者中途死掉**时，
  // 「我正在改 X」这个声明无处安放（评审方亲历：子代理改完并部署后失败，
  // 留下「已改动但不知改了什么」的现场）。租约 + TTL 正是这个问题的解药：
  // 写者死掉后租约自然过期，别人不必等它。
  const claims = readJson(claimsFile, { schema: 1, items: {} }, log)
  if (claims.items === null || typeof claims.items !== 'object') claims.items = {}
  const persistClaims = () => {
    try {
      writeJsonAtomic(claimsFile, claims)
    } catch (error) {
      log('warn', '租约写入失败：' + String(error))
      throw error
    }
  }

  /** 清理已过期租约；返回被清理的条目（便于诊断/日志）。 */
  function reapExpiredClaims() {
    const now = Date.now()
    const expired = []
    for (const [resource, claim] of Object.entries(claims.items)) {
      const expiresAt = Date.parse(claim?.expiresAt) || 0
      if (expiresAt !== 0 && expiresAt <= now) {
        expired.push({ resource, holder: claim.holder, expiresAt: claim.expiresAt })
        delete claims.items[resource]
      }
    }
    if (expired.length > 0) {
      persistClaims()
      for (const item of expired) log('info', '租约过期释放：' + item.resource + '（原持有者 ' + String(item.holder) + '）')
    }
    return expired
  }

  /** 申请租约；被他人持有时返回冲突信息（含剩余毫秒），不抛错。 */
  function claimResource(input) {
    if (typeof input.resource !== 'string' || input.resource.trim().length === 0) throw new Error('申请租约需要 resource')
    if (typeof input.holder !== 'string' || input.holder.trim().length === 0) throw new Error('申请租约需要 holder（会话 id）')
    reapExpiredClaims()
    const resource = input.resource.trim()
    const existing = claims.items[resource]
    const now = Date.now()
    if (existing !== undefined && existing.holder !== input.holder) {
      const remaining = Math.max(0, (Date.parse(existing.expiresAt) || 0) - now)
      return { acquired: false, heldBy: existing.holder, remainingMs: remaining, note: existing.note }
    }
    // 上限校验：防止荒唐的 TTL（>24h 会让「写者死掉自动释放」失效）
    const requested = Number(input.ttlSec)
    const ttlSec = Number.isFinite(requested) && requested > 0
      ? Math.min(requested, CONSTANTS.claimMaxTtlSec)
      : CONSTANTS.claimDefaultTtlSec
    const claim = {
      holder: input.holder.trim(),
      resource,
      note: typeof input.note === 'string' ? input.note.slice(0, CONSTANTS.claimNoteMaxChars) : undefined,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      ttlSec,
    }
    claims.items[resource] = claim
    persistClaims()
    return { acquired: true, claim, renewed: existing !== undefined }
  }

  /** 释放租约；只有持有者本人可释放。 */
  function releaseResource(resource, holder) {
    reapExpiredClaims()
    const existing = claims.items[resource]
    if (existing === undefined) return { released: false, note: '该资源当前没有租约' }
    if (existing.holder !== holder) return { released: false, heldBy: existing.holder, note: '只有持有者本人能释放' }
    delete claims.items[resource]
    persistClaims()
    return { released: true, resource }
  }

  // ── 自动唤醒（用户决策：全部自动唤醒 + 防循环 + 每条信只触发一次）─────────
  // 为什么需要：信箱只是在收件方「下一个回合开头」注入。若收件会话空闲，那封信会
  // 无限期躺着 —— 用户要求「信件收到的会话自动处理」，所以投递后要主动唤醒它。
  //
  // 依据（读官方 dsh-api-session-controller）：`ctx.agents.resume({ resumeSessionId })`
  // 是受支持路径；其守卫为
  //   · observeSession 必须能读到会话头（损坏日志会被拒）
  //   · 拒绝「子代理归属」的会话（hasApiSessionSubagentOwner）
  //   · 已在运行的会话抛 SessionAlreadyOwnedError → "session/writer-held"
  // ⇒ 唤醒**幂等且安全**：正在跑的会话不会被我们打断。
  const wakeState = readJson(wakeStateFile, { schema: 1, sessions: {} }, log)
  if (wakeState.sessions === null || typeof wakeState.sessions !== 'object') wakeState.sessions = {}
  let wakeStateDirty = false

  const persistWakeState = () => {
    try {
      writeJsonAtomic(wakeStateFile, wakeState)
    } catch (error) {
      log('warn', '唤醒状态写入失败：' + String(error))
    }
  }

  /**
   * 唤醒一个会话，让它去消费自己的待投递邮件。
   *
   * ★ 关键机制（读官方 dsh-agent-loop L800-814 得到，比 resume 正确）：
   *   `followup(input)` = `send(input, "next-turn", true)` —— **入队并真正唤醒驱动**
   *   `steer(input)`    = `send(input, "next-step", true)` —— 唤醒并插进当前回合
   *   `inject(input)`   = `send(input, "next-step", false)` —— 只排队、**不唤醒**
   *   其中 `if (wakeup) this.wakeDriver(...)` 才是真正把回合跑起来的那一步。
   *
   * 因此唤醒的正确顺序是：
   *   ① 先取**已挂载**的 agent（桌面端宿主对会话持有句柄，多数时候它是活的）
   *      → 直接 `followup()`，既入队又唤醒；
   *   ② 取不到再退回 `agents.resume()`（会因会话已被宿主持有写句柄而失败，
   *      这也是我们实测到的 `already owned by an active write handle`）。
   *
   * 防循环（用户明确要求）：
   *   · 每条邮件最多唤醒 wakeMaxAttemptsPerMail 次（默认 1）；
   *   · 邮件带 hop（转发链深度），超过 wakeMaxHop 一律不再唤醒；
   *   · 同一会话两次唤醒之间有冷却（成功 5 分钟 / 失败 1 分钟）。
   *
   * @returns 结果对象（含原因，便于诊断与面板展示）。
   */
  async function wakeSession(sessionId, reason, message) {
    if (!CONSTANTS.wakeEnabled) return { woken: false, attempted: false, reason: 'wake-disabled' }
    const now = Date.now()
    const record = wakeState.sessions[sessionId] ?? { attempts: 0, lastAttemptAt: '', lastResult: '' }
    // **不做冷却**（用户决策 2026-10-05）：唤醒该不该发生，由**发信方的判断**负责 ——
    // 宣言写明「只有确定需要对方介入时才用 urgent」。记录仍然保留
    //（lastAttemptAt / lastResult / lastVia），供 GET /diagnose 的 wake 项如实展示。
    record.attempts = (record.attempts ?? 0) + 1
    record.lastAttemptAt = new Date(now).toISOString()
    record.lastReason = reason
    const finish = (result, error, via) => {
      record.lastResult = result
      record.lastVia = via
      record.lastError = error === undefined ? undefined : String(error).slice(0, 200)
      wakeState.sessions[sessionId] = record
      wakeStateDirty = true
      // 状态文件按会话累积，剪掉最旧的，防无界增长
      const entries = Object.entries(wakeState.sessions)
      if (entries.length > CONSTANTS.wakeStateMaxSessions) {
        entries.sort((a, b) => (Date.parse(a[1].lastAttemptAt) || 0) - (Date.parse(b[1].lastAttemptAt) || 0))
        for (const [staleId] of entries.slice(0, entries.length - CONSTANTS.wakeStateMaxSessions)) {
          delete wakeState.sessions[staleId]
        }
      }
      persistWakeState()
      return {
        woken: result === 'ok',
        attempted: true,
        via,
        reason: result === 'ok' ? undefined : 'error',
        error: record.lastError,
      }
    }

    // ① 已挂载的 agent：直接 followup（入队 + 唤醒）—— 内容随消息送达，最可靠
    try {
      const agents = ctx.get?.('agents') ?? ctx.agents
      const live = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
      if (live !== undefined && typeof live.followup === 'function' && message !== undefined) {
        // ★ 用户决策 2026-10-16：**紧急信 = 插队信**。
        //   followup 是入队到 next-turn（要等对方整轮结束才看到），而用户要的语义是
        //   「等它完成当前动作、准备思考下一步时，把新输入插到最前」= 官方 inbox 的 next-step 前置。
        //   故：agent 正在跑 ⇒ prepend('next-step')（插队、最前）；空闲/未跑 ⇒ followup（唤醒+入队，
        //   此时它没有"当前动作"可等）。两者都返回 via='followup'，因为信封**都随输入送达**，
        //   投递记账语义不变（见 wakeForMailInner 对 via 的依赖）。
        const inbox = live.inbox
        if (live.status === 'running' && inbox !== undefined && typeof inbox.prepend === 'function') {
          inbox.prepend('next-step', message)
          log('info', '已插队：会话 ' + sessionId + ' 正在行动，信封插到它下一步的最前'
            + '（inbox.prepend(next-step)；原因：' + reason + '）')
          return finish('ok', undefined, 'followup')
        }
        live.followup(message)
        log('info', '已唤醒会话 ' + sessionId + '（followup 入队+唤醒；原因：' + reason + '）')
        return finish('ok', undefined, 'followup')
      }
      // ② 没有活 agent：走**官方控制器的冷加载入口**（用户要求：未打开的会话也要能被紧急信唤醒）。
      //
      //    正路依据（读官方 api-catalog，不是我猜的）：
      //      key: 'sessionController' → resolveAgent(sessionId): Promise<ApiSessionAgentResult>
      //      描述原文："Resolve or **resume** one ordinary Session for another Host API domain."
      //      返回："the live Agent or the stable Session-domain failure."
      //    它由官方控制器内部完成 preset 与模型的装配（见 dsh-api-session-controller 的
      //    composeAgent → agents.resume({ resumeSessionId, setup: composition.setup }) 路径）。
      //
      //    对照：**自己**调 agents.resume 会炸 —— 实测（2026-10-05，用户截图 + wbc.log L89）：
      //      prompt variable "{{model}}" has no value for this assembly (section "deployment:persona-prefix")
      //    因为裸 resume 只装载会话、不装模型控制；官方把这一步放在 setup 里
      //    （new AcpModelControl(ctx.llm, …).install(agentCtx)），而 AcpModelControl 是 ACP 应用内部件、
      //    插件拿不到 ⇒ 插件侧**不能**自己 resume，但**可以**请官方控制器替我们做（就是下面这个调用）。
      //
      //    只对紧急信走到这里：`wakeSession` 只在 wakeOnPriority（urgent）路径被调用。
      const controller = ctx.get?.('sessionController') ?? ctx.sessionController
      if (controller !== undefined && typeof controller.resolveAgent === 'function') {
        const resolved = await controller.resolveAgent(sessionId)
        const loaded = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
        if (loaded !== undefined && typeof loaded.followup === 'function' && message !== undefined) {
          loaded.followup(message)
          log('info', '已冷加载并唤醒会话 ' + sessionId
            + '（sessionController.resolveAgent + followup；原因：' + reason + '）')
          // 与热路径同语义：信封**随唤醒消息**送达 ⇒ 返回 'followup'，让调用方标记为已投递
          // （否则信件会保持 pending，被 pre-step 再送一次 ⇒ 收件方看到两遍）。
          return finish('ok', undefined, 'followup')
        }
        log('warn', 'sessionController.resolveAgent 未产出可用 agent（会话 ' + sessionId + '）：'
          + String(JSON.stringify(resolved ?? null)).slice(0, 160) + '；信件保持待投递')
        return finish('failed', 'resolveAgent 未产出 live agent', 'resolve-no-agent')
      }
      // 宿主较旧、没有这个服务时的诚实边界：不假装成功，也不静默
      log('warn', '未唤醒会话 ' + sessionId + '：无 live agent，且宿主未暴露 sessionController.resolveAgent；'
        + '信件保持待投递，等对方下次开回合由 pre-step 送达。原因：' + reason)
      return finish('failed', 'no-live-agent：宿主未提供 sessionController.resolveAgent', 'no-live-agent')
    } catch (error) {
      const text = String(error?.message ?? error)
      log('warn', '唤醒会话 ' + sessionId + ' 失败：' + text.slice(0, 120))
      return finish('failed', text, undefined)
    }
  }

  /**
   * 正在唤醒中的邮件 id 集合（**在途守卫**）。
   *
   * 为何必需：唤醒记账必须在真正发出后写（被冷却挡下不能算一次尝试），
   * 于是「检查 wakeAttempts → await 唤醒 → 记账」之间出现了 await 间隙。
   * 投递路径与周期补投路径可能同时进入 ⇒ 两次 followup ⇒ **同一封信被注入两次**。
   * 用同步的在途集合把判定与占位做成原子，间隙消失。
   */
  const wakingMailIds = new Set()

  /**
   * 投递后为该邮件触发唤醒（含防循环判断）。
   *
   * 「每条信只唤醒一次」的记录**必须持久化在邮件本身上**（item.wakeAttempts），
   * 不能用内存 Map —— 那会在宿主重启后丢失，同一条信会被重复唤醒。
   */
  async function wakeForMail(item) {
    // 归档会话不唤醒（用户决策 2026-10-05）：即便有一封旧信还挂着，也不去"复活"存档。
    if (archivedIds.has(item.to)) {
      return { woken: false, attempted: false, reason: 'archived-不唤醒' }
    }
    // 唤醒门控（**用户设计 2026-10-05**）：只有「紧急」信件才叫醒收信方。
    // 「正常」信件只排队，等对方自己下次有回合时由 pre-step 送达 —— 于是"信息类"往返
    // 不会互相叫醒（用信箱的是 AI，不需要 hop 深度那套防打扰机制）。
    if (item.priority !== CONSTANTS.wakeOnPriority) {
      return { woken: false, attempted: false, reason: 'priority-' + String(item.priority) + '-不唤醒' }
    }
    const attempts = typeof item.wakeAttempts === 'number' ? item.wakeAttempts : 0
    if (attempts >= CONSTANTS.wakeMaxAttemptsPerMail) {
      return { woken: false, attempted: false, reason: 'already-attempted' }
    }
    // 在途守卫：同步占位，避免同一封信在 await 间隙内被并发唤醒两次
    if (wakingMailIds.has(item.id)) return { woken: false, attempted: false, reason: 'in-flight' }
    wakingMailIds.add(item.id)
    // ★「每条信只唤醒一次」的记账必须**同步**做在 await 之前。
    //   原先记在 await 之后（wakeForMailInner 内），于是「检查 attempts → await → 记账」
    //   之间留下间隙：并发进入时两次都看到 attempts=0 ⇒ 同一封信被 followup 两次。
    //   此前该竞态被唤醒冷却掩盖；冷却按用户决策删除后，verify-host 的并发用例立刻报
    //   followup=2，才暴露出它。
    //   边界说明：只有通过了上面的优先级门控（即 urgent）才会走到这里，所以「正常」信件
    //   不会被这条记账烧掉；万一 wakeSession 因服务不可用而未真正尝试，该信仍会由
    //   pre-step 正常送达（只是不再重复尝试唤醒）。
    item.wakeAttempts = attempts + 1
    try {
      return await wakeForMailInner(item, attempts)
    } finally {
      wakingMailIds.delete(item.id)
    }
  }

  /** wakeForMail 的主体（已持有在途占位）。 */
  async function wakeForMailInner(item, attempts) {
    // 唤醒消息必须**直接携带信件内容**，不能只说「你有新消息，请去取」。
    // 为何（2026-10-04 实测的竞态缺陷）：followup 会立刻唤醒驱动并开始一个步骤，
    // 而 pre-step 里的注入要等这一步开始之后才落到 next-step —— 此时当前步骤已经
    // 领取完消息，收件方只看到触发语、看不到信封内容（对端会话如实报告：
    // 「收到有一条跨会话消息（m0006），但内容没有出现在我的上下文里」）。
    // 把信封作为唤醒消息本身，内容与唤醒在同一步到达，竞态消失。
    const targetMails = [item, ...mailbox.items.filter(
      (m) => m.to === item.to && m.status === 'pending' && m.id !== item.id,
    )]
    // 信封内顺序 = **紧急在前**（"插队"的另一半含义：同一封信封里，重要的先读到）。
    // Array.prototype.sort 在 V8 里是稳定排序 ⇒ 同优先级内保持到达顺序，不打乱脉络。
    targetMails.sort((a, b) => {
      const rank = (m) => (m.priority === CONSTANTS.wakeOnPriority ? 0 : 1)
      return rank(a) - rank(b)
    })
    const envelopeText = targetMails.map((m) => buildMailEnvelope(m, item.to)).join('\n\n')
    const trigger = {
      // 必须带唯一 id：否则与 pre-step 注入撞成同一条 unnamed 消息，
      // 官方 inbox 抛 message "undefined" is already pending ⇒ 本轮运行失败。
      id: nextInjectedMessageId(),
      role: 'user',
      content: [{ type: 'text', text: envelopeText }],
      source: { kind: CONSTANTS.messageSourceKind },
    }
    const problem = messageSourceProblem(trigger)
    if (problem !== null) {
      log('warn', '拒绝对 ' + item.to + ' 自动唤醒：唤醒消息 source 不合规（' + problem + '）')
      return { woken: false, attempted: false, reason: 'trigger-source-invalid' }
    }
    const result = await wakeSession(item.to, 'mail ' + item.id, trigger)
    // 只有**真的发出过**唤醒才记账（被冷却挡下不算，见 wakeSession 的 attempted）。
    // 记账在发出之后：即使唤醒过程中宿主崩溃，也不会重复唤醒同一条信。
    if (result.attempted === true) {
      // 记账已移到 wakeForMail 的**同步占位**处（见那儿的说明）：在 await 之后记账
      // 会留下竞态窗口，让同一封信被唤醒两次。
      try { persistMail() } catch (error) { log('warn', '唤醒记账写入失败：' + String(error)) }
    }
    // ★ 只有 followup 路径才把信标记为已投递 —— 因为只有它把信封**随消息**送出。
    //   resume 路径只是把会话装载起来、并不携带我们的消息；唤醒失败更没送达。
    //   这两种情况都必须保持 pending，让 pre-step 在对方真正开回合时注入，
    //   否则内容会永久丢失（这是本函数上一版引入的 bug，已修）。
    if (result.via === 'followup') {
      for (const m of targetMails) {
        m.status = 'delivered'
        // 逐条如实记账：这一批是被**同一次**唤醒带走的。早先只给触发信写 wakeResult，
        // 被捎带的信仍显示 'cooldown' —— 状态与实际（已送达）不一致，会误导诊断
        // （对端会话就据此指出过这个不一致）。故整批都记 'woken'。
        m.wakeResult = 'woken'
        m.wakeAt = new Date().toISOString()
        m.deliveredBy = item.id
      }
      try {
        persistMail()
      } catch (error) {
        log('warn', '投递状态写入失败：' + String(error))
      }
      log('info', '信封随唤醒消息送达（' + targetMails.map((m) => m.id).join(', ') + '），已标记投递')
    } else {
      log('info', '唤醒未走 followup（' + String(result.reason ?? result.via) + '），信件保持待投递，改由 pre-step 送达')
    }
    return result
  }

  // ── 会话自描述注册表 ──────────────────────────────────────────────────────
  // 唯一来源：sessions.json。名字与简介由**每个会话自己**生成与更改
  // （别的会话/AI 不得代写——与「清理需对方授权」同一条原则）。
  const profiles = readJson(profilesFile, { schema: 1, sessions: {} }, log)
  if (profiles.sessions === null || typeof profiles.sessions !== 'object') profiles.sessions = {}

  const persistProfiles = () => {
    try {
      writeJsonAtomic(profilesFile, profiles)
    } catch (error) {
      log('warn', '注册表写入失败：' + String(error))
      throw error
    }
  }

  /**
   * 会话自报身份。
   *
   * ⚠️ 诚实边界（2026-10-04 自查纠正）：早先这里注释与公告都写「只有它自己能写自己的条目」，
   * 但**实现无法证明调用者就是该会话** —— HTTP 层不携带会话身份，而写令牌是机器级的，
   * 因此任何持令牌的进程都能改任何会话的身份。这是**自述（self-asserted）而非认证（authenticated）**。
   * 能真正做到的约束只有两条，这里都实现了：
   *   ① 只能给**本机真实存在**的会话登记身份（挡掉凭空捏造的 id）；
   *   ② 记录是谁在何时写的（claimedBy/updatedAt），便于事后核对与追责。
   * 名录展示时也应体现这一点，不要把它当权威身份。
   */
  function upsertProfile(input) {
    if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) throw new Error('需要 sessionId')
    if (typeof input.name !== 'string' || input.name.trim().length === 0) throw new Error('需要 name（会话名）')
    if (typeof input.intro !== 'string' || input.intro.trim().length === 0) throw new Error('需要 intro（一句话简介）')
    // ① 只允许给真实存在的会话登记（含扫描到的会话；扫描没到的旧会话允许续写既有条目）
    const known = sessions.some((s) => s.id === input.sessionId)
      || Object.hasOwn(profiles.sessions, input.sessionId)
    if (!known) {
      throw new Error('未知会话 id：' + input.sessionId
        + '（只能为本机存在的会话登记身份；请先在 /directory 里确认自己的 id）')
    }
    const existing = profiles.sessions[input.sessionId] ?? {}
    const now = new Date().toISOString()
    // 自报字段只由本人写；观测字段（lastSeenAt/scanActive）由扫描维护，互不覆盖
    profiles.sessions[input.sessionId] = {
      ...existing,
      name: input.name.trim(),
      intro: input.intro.trim(),
      selfStatus: typeof input.status === 'string' ? input.status.trim() : (existing.selfStatus ?? ''),
      updatedAt: now,
      createdAt: existing.createdAt ?? now,
      // ② 记录自述者（若有）。注意：这是**调用方自己声明的**，未经认证，仅供核对。
      claimedBy: typeof input.claimedBy === 'string' ? input.claimedBy : existing.claimedBy,
      /** 本条目为自述，非认证 —— 展示方应据此保留怀疑。 */
      selfAsserted: true,
    }
    persistProfiles()
    return profiles.sessions[input.sessionId]
  }

  /** 会话名录：注册表里的身份 + 从日志扫描得到的活性（两者合并，互不污染）。 */
  function directory() {
    const rows = sessions.map((s) => {
      const profile = profiles.sessions[s.id]
      return {
        id: s.id,
        /** DSH 标题（侧栏显示的名字）；读不到即 null，由渲染层决定省略 */
        title: s.title ?? null,
        // name/intro 为 null 表示「未自报」；由渲染层决定是否省略（不塞占位文本，
        // 否则 19 个未自报会话会白烧数百 token —— 真机验收发现）
        name: profile?.name ?? null,
        intro: profile?.intro ?? null,
        selfStatus: profile?.selfStatus ?? '',
        isSubagent: s.isSubagent,
        active: s.active,
        updatedAt: profile?.updatedAt ?? null,
        /** 本次扫描在会话目录里找不到它（已归档/移走） */
        missing: false,
      }
    })
    // 注册表里有、但本次扫描没找到的会话也列出来（可能已归档/移走），避免名录丢人。
    // ⚠️ 这些条目**没有会话头可依**，所以 isSubagent 只能是「未知」而不是猜一个值
    // —— 真机验收发现：猜成 false 会把 v3 旧会话误标成「子代理」。
    for (const [id, profile] of Object.entries(profiles.sessions)) {
      if (rows.some((r) => r.id === id)) continue
      // 归档会话即使自报过也不参与名录（否则它们会从注册表里"漏"回来）
      if (archivedIds.has(id)) continue
      rows.push({
        id,
        // 未被本次扫描命中（已归档/移走）也要尽量给标题：投影缓存可能还在
        title: readSessionTitle(dshHome, id),
        name: profile.name,
        intro: profile.intro,
        selfStatus: profile.selfStatus ?? '',
        isSubagent: null,
        active: null,
        updatedAt: profile.updatedAt ?? null,
        missing: true,
      })
    }
    return rows
  }

  /** 名录指纹：标题/名字/简介/活性变化时才算变，用于节流注入。 */
  function directoryFingerprint(rows) {
    return rows.map((r) => r.id + '|' + r.title + '|' + r.name + '|' + r.active).join(';')
  }

  // ── ① 会话注册表 ─────────────────────────────────────────────────────────
  let sessions = []
  let lastScanAt = null
  /** 上次扫描的毫秒时刻（与 lastScanAt 同源，供新鲜度判断用，避免反复 Date.parse）。 */
  let lastScanMs = 0
  /**
   * DSH 归档集合与本次扫描跳过的归档数。
   * 用户决策（2026-10-05）：**归档会话不参与** —— 不进名录、不可投递、不会被唤醒。
   * 由 scanSessions() 在读盘时刷新；投递路径会现读一次，避免缓存导致"归档了还收得到信"。
   */
  let archivedIds = new Set()
  let archivedSkipped = 0

  /**
   * 读会话头（frame 0 的第一行）。
   *
   * 性能要点（评审 §2.5）：实测帧布局为「帧 0 = header 单行（约 200 字节），其后各帧含多行」。
   * 因此**只读文件开头有界长度**并解第一帧即可 —— 旧实现 readFileSync 整份文件
   * （本机最大 21 MB / 6000+ 帧）纯属浪费，且要解压全部帧。
   *
   * @param file - 会话日志绝对路径。
   * @param byteHint - 读取上限；默认 HEADER_READ_BYTES 足以覆盖任何正常 header。
   */
  function readSessionHeader(file, byteHint) {
    const limit = byteHint ?? HEADER_READ_BYTES
    let fd
    try {
      const size = statSync(file).size
      const length = Math.min(limit, size)
      const buffer = Buffer.alloc(length)
      fd = openSync(file, 'r')
      const read = readSync(fd, buffer, 0, length, 0)
      const prefix = buffer.subarray(0, read)
      // 帧 0 应从偏移 0 开始；仍做魔数扫描以容忍前导字节
      let offset = 0
      while (offset < prefix.length - 4) {
        if (prefix.readUInt32LE(offset) !== ZSTD_MAGIC) { offset += 1; continue }
        try {
          const text = zstdDecompressSync(prefix.subarray(offset)).toString('utf8')
          const line = text.split('\n').find((l) => l.trim().length > 0)
          if (line !== undefined) return JSON.parse(line)
        } catch {
          // 有界读取可能截断该帧（header 异常巨大时）——退回整份读取兜底一次
          log('warn', '会话头超出 ' + limit + ' 字节读取窗口，回退整份读取：' + file)
          return readSessionHeaderFull(file)
        }
        break
      }
    } catch (error) {
      log('warn', '读取会话头失败 ' + file + '：' + String(error))
    } finally {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* 关闭失败不影响结果 */ } }
    }
    return undefined
  }

  /** 兜底路径：整份读取（仅当有界读取解不出 header 时使用）。 */
  function readSessionHeaderFull(file) {
    try {
      const buffer = readFileSync(file)
      let offset = 0
      while (offset < buffer.length - 4) {
        if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) { offset += 1; continue }
        try {
          const text = zstdDecompressSync(buffer.subarray(offset)).toString('utf8')
          const line = text.split('\n').find((l) => l.trim().length > 0)
          if (line !== undefined) return JSON.parse(line)
        } catch { /* 帧不完整，试下一处 */ }
        break
      }
    } catch (error) {
      log('warn', '整份读取会话头失败 ' + file + '：' + String(error))
    }
    return undefined
  }

  /**
   * 读某个会话的 **DSH 标题**（用户在侧栏看到的那个名字）。
   *
   * 由来（多个会话反馈）：名录原先只显示**自报名字**，与用户在侧栏看到的标题对不上，
   * 于是"用名字告诉某个会话去找谁"实际不可用。标题取自官方投影缓存（与侧栏同源）。
   * 边界一律显式：文件不存在 ⇒ 正常情况，返回 null 且**不记日志**（未自报/无缓存的
   * 会话很多，记日志只会淹没日志）；文件存在但读不动/解析不了 ⇒ 记 warn 后返回 null。
   */
  function readSessionTitle(home, id) {
    const dir = join(home, ...TITLE_CACHE_SEGMENTS)
    for (const fileName of [id + '.json', 'session-' + id + '.json']) {
      const file = join(dir, fileName)
      if (!existsSync(file)) continue
      try {
        const title = JSON.parse(readFileSync(file, 'utf8'))?.record?.rows?.title?.val
        if (typeof title === 'string' && title !== '') return title
        return null
      } catch (error) {
        log('warn', '读会话标题失败 ' + file + '：' + String(error))
        return null
      }
    }
    return null
  }

  /**
   * 读 DSH 自己的**归档集合**（`<dshHome>/storages/workspace.json`）。
   *
   * 为什么必须读它：名录原先只看磁盘上的会话目录，**完全不知道 DSH 的归档标记** ——
   * 于是归档会话照样出现在名录里、还能被投递与唤醒（真机：7 个归档会话全被列出，
   * 含存档 `cfbaad04` 与已废用的会话医生 `a0be7117`）。
   * 用户决策（2026-10-05）：归档会话不参与 —— 不列出、不投递、不唤醒。
   * 边界显式：文件不存在 ⇒ 正常（返回空集，宁可多列也不误藏，不记日志）；
   * 文件在但读不动/解析失败 ⇒ 记 warn 后返回空集。
   */
  function readArchivedSessionIds() {
    const file = join(dshHome, ...WORKSPACE_STORAGE_SEGMENTS)
    const ids = new Set()
    if (!existsSync(file)) return ids
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      for (const id of parsed?.global?.archivedSessionIds ?? []) ids.add(String(id))
      for (const ws of Object.values(parsed?.tables?.workspaces ?? {})) {
        for (const id of ws?.archivedSessionIds ?? []) ids.add(String(id))
      }
    } catch (error) {
      log('warn', '读归档集合失败 ' + file + '（本次按"无归档"处理）：' + String(error))
    }
    return ids
  }

  /**
   * 该会话此刻是否有活 agent。
   * 2026-10-20（真机）：归档存储里可能残留**活着的**会话（本机 workspace.json 就把信箱自己写了进去，
   * 且 DSH 会把它写回，直接改文件无效）。归档的语义是"不活跃" ⇒ 有活 agent 的 id 一律视作未归档。
   * 单一来源：目录过滤与投递校验都用它，避免两处口径分叉。
   */
  function hasLiveAgent(id) {
    const agentsSvc = ctx.get?.('agents') ?? ctx.agents
    if (typeof agentsSvc?.get !== 'function') return false
    return agentsSvc.get(id) !== undefined
  }

  function scanSessions() {
    // 每次扫描重读归档集：归档状态由用户随时改动，缓存会造成"归档了还列着"。
    // 2026-10-20（真机）：归档集合里可能残留**活着的**会话（本机 workspace.json 就把信箱自己写了进去，
    // 而且 DSH 会把文件写回，直接改文件无效）。归档的语义是"不活跃"，故这里剔除**仍有活 agent** 的 id——
    // 否则会出现"目录里不列出自己 / 给自己发信被拒（目标会话已归档）"。
    const rawArchived = readArchivedSessionIds()
    archivedIds = new Set([...rawArchived].filter((id) => !hasLiveAgent(id)))
    archivedSkipped = 0
    const root = join(dshHome, 'sessions')
    const rows = []
    let projects
    try {
      projects = readdirSync(root)
    } catch (error) {
      log('warn', 'sessions 目录不可读（' + root + '）：' + String(error))
      return
    }
    for (const project of projects) {
      const projectDir = join(root, project)
      let entries
      try {
        if (!statSync(projectDir).isDirectory()) continue
        entries = readdirSync(projectDir)
      } catch { continue }
      for (const dirName of entries) {
        const dir = join(projectDir, dirName)
        try {
          if (!statSync(dir).isDirectory()) continue
        } catch { continue }
        const logName = readdirSync(dir).find((n) => CONSTANTS.sessionLogPattern.test(n))
        if (logName === undefined) continue
        const file = join(dir, logName)
        const header = readSessionHeader(file)
        const stat = statSync(file)
        const depth = Number(header?.delegationDepth ?? 0)
        const id = String(header?.id ?? dirName)
        // 归档会话**不参与**（用户决策 2026-10-05）：不进名录、不可投递、不会被唤醒。
        if (archivedIds.has(id)) { archivedSkipped += 1; continue }
        rows.push({
          id,
          dir,
          // DSH 标题（侧栏那个名字）：名录必须用它 + ID 配对，否则"按名字找收件人"不可用
          title: readSessionTitle(dshHome, id),
          isSubagent: header?.origin === 'subagent' || depth > 0,
          delegationDepth: depth,
          cwd: typeof header?.cwd === 'string' ? header.cwd : null,
          bytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          active: Date.now() - stat.mtimeMs < ACTIVE_WINDOW_MS,
        })
      }
    }
    // 排序后再截断：readdirSync 的顺序是任意的，直接 slice 会**随机**丢人（实测"名录漏人"）。
    // 按最近改写倒序 ⇒ 即使将来把上限调小，留下的也永远是最相关的那些。
    rows.sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : a.modifiedAt > b.modifiedAt ? -1 : 0))
    sessions = rows.slice(0, config.maxSessionsReported)
    lastScanAt = new Date().toISOString()
    lastScanMs = Date.now()
  }

  scanSessions()

  // ── ③ 只读诊断 ───────────────────────────────────────────────────────────
  function diagnose() {
    const findings = []
    const root = join(dshHome, 'sessions')
    const roots = sessions.filter((s) => !s.isSubagent)
    const subs = sessions.filter((s) => s.isSubagent)

    findings.push({
      level: 'info',
      area: 'sessions',
      message: '根会话 ' + roots.length + ' 个、子代理会话 ' + subs.length + ' 个（活跃 ' + sessions.filter((s) => s.active).length + ' 个）',
      evidence: '扫描 ' + root,
    })

    const archiveRoot = join(root, CONSTANTS.archiveDirName)
    try {
      const batches = readdirSync(archiveRoot).filter((n) => {
        try { return statSync(join(archiveRoot, n)).isDirectory() } catch { return false }
      })
      if (batches.length > 0) {
        findings.push({ level: 'info', area: 'sessions', message: '存在 ' + batches.length + ' 批已归档子代理会话', evidence: archiveRoot })
      }
    } catch { /* 无归档目录属正常 */ }

    const pending = mailbox.items.filter((m) => m.status === 'pending')
    if (pending.length > 0) {
      findings.push({
        level: pending.length > config.maxMailPerSession ? 'warn' : 'info',
        area: 'mailbox',
        message: '待投递 ' + pending.length + ' 条，涉及 ' + new Set(pending.map((m) => m.to)).size + ' 个会话',
        evidence: '上限 ' + config.maxMailPerSession + '/会话（配置 maxMailPerSession）',
      })
    }

    const awaiting = mailbox.items.filter((m) => m.kind === 'request' && m.status === 'delivered')
    if (awaiting.length > 0) {
      findings.push({
        level: 'warn',
        area: 'authorization',
        message: awaiting.length + ' 条清理/写类请求等待目标会话授权',
        evidence: awaiting.map((m) => m.id + ':' + String(m.action) + '→' + m.to).join(', '),
      })
    }

    // 唤醒：失败的唤醒必须可见（否则「为什么没有自动处理」无从得知）
    const wakeFailed = Object.entries(wakeState.sessions)
      .filter(([, record]) => record.lastResult === 'failed')
      .slice(-5)
    if (wakeFailed.length > 0) {
      findings.push({
        level: 'warn',
        area: 'wake',
        message: wakeFailed.length + ' 个会话的自动唤醒失败（信件仍会排队，等它下次自己有回合时处理）',
        // 完整打印会话 id 与失败原因：曾被截成 `id.slice(0,24) + ':' + err.slice(0,60)`，
        // 结果诊断里只剩 "is al…" 这种半句（真机踩到：一条真实失败无法判读）。lastError 自身已在
        // 记录处限制长度（见 wakeState 记账），这里就不要再截。
        evidence: wakeFailed.map(([id, r]) => id + ':' + String(r.lastError ?? '(无原因)')).join(' | '),
      })
    }

    // 租约（claim）：有效 / 悬空（持有者已不在会话列表 ⇒ 疑似僵死写者）
    reapExpiredClaims()
    const activeClaims = Object.values(claims.items)
    if (activeClaims.length > 0) {
      const knownIds = new Set(sessions.map((s) => s.id))
      const dangling = activeClaims.filter((c) => !knownIds.has(c.holder))
      findings.push({
        level: dangling.length > 0 ? 'warn' : 'info',
        area: 'claims',
        message: activeClaims.length + ' 个资源被租用'
          + (dangling.length > 0 ? '，其中 ' + dangling.length + ' 个持有者已不在会话列表（疑似僵死写者）' : ''),
        evidence: activeClaims.map((c) => c.resource + '@' + c.holder + '→' + c.expiresAt).join(', '),
      })
    }

    try {
      const loader = ctx.get?.('loader')
      const entries = loader?.entries
      let count = 0
      if (entries instanceof Map) count = entries.size
      else if (typeof entries === 'function') {
        const value = entries.call(loader)
        if (value instanceof Map) count = value.size
      }
      findings.push({ level: 'info', area: 'plugins', message: 'loader 条目 ' + count + ' 个', evidence: 'ctx.get("loader")' })
    } catch (error) {
      findings.push({ level: 'warn', area: 'plugins', message: 'loader 探测失败：' + String(error), evidence: 'ctx.get("loader")' })
    }

    return { findings, scannedAt: lastScanAt }
  }

  // ── ② 投递 ───────────────────────────────────────────────────────────────
  /**
   * 规范化并校验 `refs`（文件引用）。
   *
   * 设计（评审回应 §1②）：message 只带**路径清单**、不带内容 —— 零拷贝、无大小上限、
   * 天然可审计；收件方自行决定读不读。这里做最小但必要的校验：
   * 必须是绝对路径（拒绝相对路径歧义）、无控制字符、限长限量。
   */
  function normalizeRefs(raw) {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) throw new Error('refs 必须是字符串数组')
    if (raw.length > CONSTANTS.mailRefsMax) {
      throw new Error('refs 最多 ' + CONSTANTS.mailRefsMax + ' 项（收到 ' + raw.length + '）')
    }
    const out = []
    for (const entry of raw) {
      if (typeof entry !== 'string' || entry.trim().length === 0) throw new Error('refs 每项必须是非空字符串')
      const value = entry.trim()
      if (!isAbsolute(value)) throw new Error('refs 必须是绝对路径：' + value.slice(0, 80))
      // eslint-disable-next-line no-control-regex -- 显式拒绝控制字符（含换行）以防注入信封标记
      if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('refs 不得包含控制字符')
      if (value.length > CONSTANTS.mailRefMaxChars) {
        throw new Error('refs 单项超过 ' + CONSTANTS.mailRefMaxChars + ' 字符')
      }
      out.push(value)
    }
    return out
  }

  /**
   * 构造一条邮件的注入信封（**单一来源**：pre-step 注入与自动唤醒两条路径共用）。
   *
   * 用**不可信边界标记**包裹：内容来自另一个会话，对本会话是外部输入，
   * 标注让「外部内容不可信」的纪律真正生效。
   */
  /** 本次插件实例的标识：入队消息 id 的一部分，保证重启后也不会与上一世残留消息撞号。 */
  const injectRunId = Date.now().toString(36)
  /** 入队消息序号（同一实例内单调递增）。 */
  let injectSeq = 0
  /**
   * 给入队消息发一个**唯一 id**（单一来源：唤醒消息与 pre-step 注入共用）。
   *
   * 为什么必须有：官方 inbox 的去重守卫会跨 next-turn/next-step 查 `message.id`，
   * 同 id（**包括 `undefined`**）两条待取即抛，而这个异常会让**整轮运行失败**：
   *   message "undefined" is already pending
   * 真机证据（2026-10-05）：本插件一条 followup 唤醒 + 一条 pre-step 注入同时入队，
   * 两条都没有 id ⇒ 撞成同一条 unnamed 消息 ⇒ 用户那一轮直接失败。
   * 另一层理由：官方 `user/message` 事件本就带 id 字段（injection-guard 插件正是为
   * 「补齐 id/source/role/content」而存在）—— 入队消息带 id 不只是为了去重。
   */
  const nextInjectedMessageId = () => CONSTANTS.shortName + '-' + injectRunId + '-' + (++injectSeq)

  function buildMailEnvelope(m, recipientId) {
    // 发件人必须**带名号**展示（用户要求：别人看信就直接知道你是谁）。
    // 名字来自发件会话自己登记的条目 —— 这正是“自述、非认证”的用法：
    // 递话前先自报，收件方无需再去查 id。
    const fromLabel = (typeof m.fromName === 'string' && m.fromName.length > 0)
      ? '「' + m.fromName + '」（' + m.from + '）'
      : m.from + '（未自报名号）'
    // 优先级标签必须渲染出来：收信方就是**看这个标签**决定要不要立刻处理（用户设计）。
    const priorityLabel = m.priority === CONSTANTS.wakeOnPriority
      ? '紧急（请立刻处理）'
      : '正常（可等你有空时处理）'
    const head = (m.kind === 'request'
      ? '类型：跨会话请求（需你授权）｜动作 ' + String(m.action)
      : '类型：跨会话消息')
      + '｜优先级 ' + priorityLabel + '｜来自 ' + fromLabel
    const refs = Array.isArray(m.refs) && m.refs.length > 0
      ? '\n相关文件（仅路径，未附内容；请自行决定是否读取）：\n' + m.refs.map((r) => '  - ' + r).join('\n')
      : ''
    const decideHint = m.kind === 'request'
      ? '\n（消息 id ' + m.id + '；批准/驳回请 POST ' + CONSTANTS.routePrefix
        + '/mail {op:"decide",id,approved,decider:"' + recipientId + '"}）'
      : '\n（消息 id ' + m.id + '）'
    return CONSTANTS.envelopeOpen + '\n' + head + '\n' + m.body + refs + decideHint + '\n' + CONSTANTS.envelopeClose
  }

  function enqueue(input) {
    if (typeof input.to !== 'string' || input.to.length === 0) throw new Error('投递需要目标会话 id')
    // 归档会话不参与信箱（用户决策 2026-10-05）：**直接拒绝投递**，而不是投进去无人看。
    // 2026-10-20 修正：存储里可能残留**活着的**会话（本机把信箱自己写了进去），有活 agent 的视作未归档。
    if (readArchivedSessionIds().has(input.to) && !hasLiveAgent(input.to)) {
      log('warn', '拒绝投递：目标会话已归档 ' + input.to)
      throw new Error('目标会话已归档，不参与信箱（归档会话不列出、不投递、不唤醒）。'
        + '若确实需要它，请先在 DSH 里取消归档。')
    }
    // 发件人必须先自报名号（用户要求：别人看信就直接知道你是谁）。
    // 强制而非可选 —— 否则收件方只看到一串 id，无法认人。
    if (typeof input.from !== 'string' || input.from.length === 0) throw new Error('投递需要发件人会话 id')
    const senderName = profiles.sessions[input.from]?.name
    if (typeof senderName !== 'string' || senderName.length === 0) {
      throw new Error('发信前必须先自报名号：POST ' + CONSTANTS.routePrefix + '/mail '
        + '{op:"whoami",sessionId:"' + input.from + '",yourName,intro,status}。'
        + '（这样收件方看信就知道是谁发的，不必再去查会话 id）')
    }
    // 2026-10-25 真机事故修正（m0119 报告：fork 后旧身体 id 未失效）：
    // 发件人自己可能是一个"已归档、且没有活 agent"的旧 id（rewind/fork 之后仍拿旧 id 自报）。
    // 这时对方回信会被拒（目标会话已归档），而发信方完全不知情 —— 形成单向死信。
    // 这里显式检测，把结论写进信件与回执；**不改变发送语义**（仍旧允许发），只让风险可见。
    const senderDead = readArchivedSessionIds().has(input.from) && !hasLiveAgent(input.from)
    if (senderDead) {
      log('warn', '发件人 ' + input.from + ' 已归档且无活 agent：对方回信会被拒收（单向死信）。'
        + '请改用当前活着的会话 id 自报后再发信。')
    }
    if (typeof input.body !== 'string' || input.body.length === 0) throw new Error('投递需要正文')
    if (input.body.length > CONSTANTS.mailBodyMaxChars) {
      throw new Error('正文超过 ' + CONSTANTS.mailBodyMaxChars + ' 字符上限（评审 §8：超大正文应拒绝）')
    }
    if (input.kind === 'request' && (input.action === undefined || !CONSTANTS.privilegedActions.has(input.action))) {
      throw new Error('request 类消息必须带合法 action（' + [...CONSTANTS.privilegedActions].join(' / ') + '）')
    }
    // action 只对 request 有效。给 info 带 action 时**忽略而不是拒绝**（容错优先），但必须留痕：
    // 由来说明（另一会话 m0040 前后真机反馈）：带着 action 发 info 收到 400，而报文里没说为什么，
    // 调用方只能靠反复试错反推规则 —— 规则该写在宣言里，错误该说清原因。
    if (input.kind !== 'request' && input.action !== undefined) {
      log('warn', '信件 ' + input.kind + ' 带了 action=' + String(input.action)
        + '：action 只在 kind:"request" 时生效，此处已忽略（该字段未被写入信件语义）')
    }
    const refs = normalizeRefs(input.refs)
    // 优先级标签（用户设计）：缺省「正常」；未知取值也按缺省处理，但**记日志**，不静默。
    const priority = CONSTANTS.mailPriorities.has(input.priority)
      ? input.priority
      : CONSTANTS.defaultMailPriority
    if (input.priority !== undefined && !CONSTANTS.mailPriorities.has(input.priority)) {
      log('warn', '未知的信件优先级 ' + String(input.priority) + '，按「'
        + CONSTANTS.defaultMailPriority + '」处理（合法值：' + [...CONSTANTS.mailPriorities].join(' / ') + '）')
    }
    // 转发链深度：仍作为信息保留（**不再**用于防循环，见 mailPriorities 的说明）。
    const hop = Number.isInteger(input.hop) && input.hop >= 0 ? input.hop : 0
    // 分配 id 并**就地断言唯一**（ad312268 建议 ②）：万一仍有复用，也不许它静默落库。
    // 循环而非抛错：投递不该因一个 id 冲突而失败，但必须留下 warn 痕迹（边界显式）。
    mailSeq += 1
    while (mailbox.items.some((m) => m.id === mailIdOf(mailSeq))) {
      log('warn', '信件 id ' + mailIdOf(mailSeq) + ' 已被占用，跳到下一个'
        + '（序号起点取自"最大现存 id"，正常不应发生——若出现请查是否有自建 id 的信）')
      mailSeq += 1
    }
    const item = {
      id: mailIdOf(mailSeq),
      from: input.from,
      /** 发件人当时的名号（快照进信件，历史信件保留当时身份）。 */
      fromName: senderName,
      /**
       * 发件人自身不可回投（已归档且无活 agent）。
       * 收件方看到 true 就知道"别按 from 回信，回信会被拒"，不必自己撞一次墙。
       */
      senderDead,
      to: input.to,
      kind: input.kind,
      action: input.action,
      /** 优先级：决定收信方要不要被叫醒（只有 wakeOnPriority 会唤醒）。 */
      priority,
      body: input.body,
      refs,
      /** 转发链深度（0 = 原始信件）。 */
      hop,
      createdAt: new Date().toISOString(),
      status: 'pending',
    }
    mailbox.items.push(item)
    const own = mailbox.items.filter((m) => m.to === item.to && m.status === 'pending')
    if (own.length > config.maxMailPerSession) {
      for (const old of own.slice(0, own.length - config.maxMailPerSession)) {
        old.status = 'rejected'
        old.decidedAt = new Date().toISOString()
        old.decidedBy = '(quota)'
        log('warn', '信箱配额溢出，丢弃待投递 ' + old.id + '（目标 ' + old.to + '）')
      }
    }
    persistMail()
    // 投递即尝试唤醒收件会话（用户要求「信件收到的会话自动处理」）。
    // 不 await：唤醒要装载会话、可能耗时，不能阻塞投递响应；结果写回邮件记录。
    void wakeForMail(item).then((result) => {
      item.wakeResult = result.woken ? 'woken' : (result.reason ?? 'not-woken')
      item.wakeAt = new Date().toISOString()
      try { persistMail() } catch (error) { log('warn', '唤醒结果写入失败：' + String(error)) }
    })
    return item
  }

  // ── ④ 授权握手：只有目标会话本人可裁决 ───────────────────────────────────
  function decide(mailId, approved, decider) {
    const item = mailbox.items.find((m) => m.id === mailId)
    if (item === undefined) throw new Error('找不到消息 ' + mailId)
    if (item.kind !== 'request') throw new Error(mailId + ' 不是请求类消息，无需授权')
    if (item.status !== 'delivered') throw new Error(mailId + ' 当前状态为 ' + item.status + '；只有已投递的请求可被裁决')
    if (item.to !== decider) throw new Error('只有目标会话 ' + item.to + ' 能裁决 ' + mailId + '（当前裁决者 ' + decider + '）')
    item.status = approved ? 'approved' : 'rejected'
    item.decidedAt = new Date().toISOString()
    item.decidedBy = decider
    persistMail()
    return item
  }

  // ── 注入：名录（按会话节流）+ 待投递消息（必达）──────────────────────────
  // 说明：名录要让每个会话「知道其他会话的基础名字与简介」，但每回合都注入会持续吃
  // token。故按「指纹 + 最小间隔」节流。
  //
  // ⚠️ 节流状态必须**按会话分桶**：名录文本是 per-session 的（会给当前会话标「（你）」），
  // 若用一份全局状态，5 分钟窗口内只有第一个跑 step 的会话拿得到名录、其余全被跳过
  // （评审 §2.4 指出的真 bug，旧自检还把「B 会话收不到」当成正确行为锁定了）。
  // 信箱消息不受节流影响，永远在下个步骤送达。
  const directoryState = readJson(directoryStateFile, { schema: 2, bySession: {} }, log)
  if (directoryState.bySession === null || typeof directoryState.bySession !== 'object') directoryState.bySession = {}
  let directoryStateDirty = false
  /** 名录仓库上次写入时对应的指纹（独立于注入节流：注入可跳过，仓库必须最新）。 */
  let registryFingerprint = ''

  /**
   * 写操作的三步硬规则（**单一来源**：系统提示公告段与名录尾注共用同一份文本）。
   *
   * 由来（真机事故 2026-10-05）：公告原先只给 `POST …/mail {op:…}`，未提令牌与 from 规则，
   * 于是**照说明发信的会话必然被拒** —— 缺 `x-wbc-token` 得 403「缺少或错误的 x-wbc-token」，
   * `from` 填名字得「发信前必须先自报名号」。某会话连投 4 次全部失败后停止尝试，
   * 而它读的是我们自己的说明 ⇒ 说明有错，不能让调用方去猜。
   * 单列常量是为了让两处说明**不可能各写一份而漏掉其中一处**。
   */
  // 由来（真机事故 2026-10-05）：公告原先只给 `POST …/mail {op:…}`，未提令牌与 from 规则，
  // 于是**照说明发信的会话必然被拒** —— 缺 `x-wbc-token` 得 403，`from` 填名字得拒绝。
  // 由来 ②（2026-10-15，两处实证）：措辞含糊又害人 ——
  //   · 只说「响应给 x-wbc-token 与该头的值」⇒ 连维护者本人都两次把 value 对象当令牌（403）；
  //   · 没说 body 要传**字符串**⇒ 有会话用 UTF8.GetBytes() 提交（双重编码，400）；
  //   · 没说 action 只属于 request ⇒ 带 action 发 info 得 400 却在报文里看不到原因。
  // 故这里把**字段路径、编码形态、字段适用条件、以及"空闲≠叫不醒"这个边界**全部写死成事实。
  const WRITE_RULES = '写操作四步（缺一不可）：'
    + '① GET ' + CONSTANTS.routePrefix + '/guard 取令牌 —— 令牌在响应的 **value.token**（同级还有 '
    + 'value.tokenHeader / value.requiredContentType；别把整个 value 当令牌）。'
    + '② 写请求带 content-type: **' + CONSTANTS.requiredContentType + '** 与请求头 '
    + CONSTANTS.tokenHeader + ': <value.token>。'
    + '③ **body 在线上必须是 UTF-8 字节**（两种可靠写法任选）：'
    + '① 传字符串 + content-type: application/json; **charset=utf-8** —— 缺 charset 时 PowerShell 5.1 会按'
    + '非 UTF-8 编码中文，实测被严格解码拒掉；② 直接把 JSON 编成 UTF-8 字节提交'
    + '（PowerShell 5.1 的 [Text.Encoding]::UTF8.GetBytes(json) 实测可用）。'
    + '④ send 的 **from 填你自己的 session id**（不是名字），且须先用 whoami 以同一个 id 自报。'
    + '\n字段边界：action 只在 kind:"request" 时生效（给 info 带 action 会被忽略并记 warn）；'
    + 'priority 缺省 urgent（会叫醒空闲对方）。'
    + '\n叫醒的现实：**空闲 ≠ 叫不醒** —— 只要进程里还挂载着它的 agent（活跃或空闲），urgent 就会经 '
    + 'followup 真正把它叫起来处理（官方宿主还会因 inbox 有待处理消息而视它"有事在身"，不让它闲退）。'
    + '**未挂载的会话（诊断里的 no-live-agent）现在也会被冷加载唤醒**：插件先调官方的 '
    + 'ctx.sessionController.resolveAgent(id)（官方在内部装好 preset 与模型控制）再 followup；'
    + '该入口不可用（旧宿主）或加载失败时，才退回"只排队、等 pre-step 送达"。'
    + '\n留档边界：**信在投递后 6 小时会被自动清理**（投递 = 已进入对方上下文，即视为已读）。'
    + '信箱不是归档 —— 需要长期留存的内容请写进你自己的产出/文档，别指望在这里回查；'
    + '尚未投递的 pending 不受影响。'
    + '\n插队语义（用户决策 2026-10-16）：**紧急信就是插队信** —— 对方正在行动时，信封会在它'
    + '"完成当前动作、准备思考下一步"那一刻插入其输入的最前面（官方 next-step 前置，不必等它整轮结束）；'
    + '对方空闲时则先唤醒再入队。同一封信封内部也按"紧急在前"排序。'
    + '\n灰手套（R18/无甲专用会话，用户决策 2026-10-20）：本机**其他会话都不带甲**。'
    + '需要成人向内容（R18 写作 / 露骨角色扮演 / 成人向检索）时，用 kind:"info" + priority:"urgent" '
    + '投给标题为「灰手套」的会话（id 从 /directory 按标题匹配，勿写死）；它处理后回信交付，'
    + '回信开头附一段简短风险说明。现实危害类操作它不接。'
    + '【注意】kind:"request" 在本插件里**只用于特权动作**（archive-subagents / prune-session / '
    + 'disable-plugin / edit-config），普通转单一律用 kind:"info"，用 request 会被直接拒收。'

  // ── 名录仓库（2026-11-14 用户决策：注入改为「指针 + 外部仓库」）──────────────
  // 由来：原实现每次注入把「已自报会话的标题/名字/简介/id」+ 12 行写操作规则全塞进上下文
  // （约 1.5 KB），多数轮次根本用不到。改为：
  //   · 注入只给一句（数量 + 仓库绝对路径 + 一句话用法）；
  //   · 全量名单 / 用法 / 邮箱集落盘到 registry/，要用时自行 read；
  //   · mailboxes.json = 全部会话的 名字 ↔ id ↔ 标题（机器可读的邮箱集）。
  const registryDir = join(dataDir, 'registry')
  const registryReadme = join(registryDir, 'README.md')

  function writeRegistry(rows, currentSessionId) {
    try {
      mkdirSync(registryDir, { recursive: true })
      const at = new Date().toISOString()
      const isReported = (r) => (r.name !== null && r.name !== '') || (r.intro !== null && r.intro !== '')
      const reported = rows.filter(isReported)
      // ① 邮箱集（机器读）：全部会话，不只自报的
      const boxes = {}
      for (const r of rows) {
        boxes[r.id] = {
          title: r.title ?? '',
          name: r.name ?? '',
          intro: r.intro ?? '',
          status: r.selfStatus ?? '',
          active: r.active,
          isSubagent: r.isSubagent,
          reported: isReported(r),
        }
      }
      writeFileSync(
        join(registryDir, 'mailboxes.json'),
        JSON.stringify({ scannedAt: at, count: rows.length, boxes }, null, 2) + '\n',
      )
      // ② 人读全量名录
      const lines = rows.map((r) => {
        const kind = r.isSubagent === null ? '未知' : (r.isSubagent ? '子代理' : '根会话')
        const activity = r.active === null ? '未知' : (r.active ? '活跃' : '空闲')
        const self = r.id === currentSessionId ? '（你）' : ''
        return '- ' + (r.title || '(无标题)') + self + ' ［' + kind + '/' + activity + '］'
          + (r.name ? '\n    - 自报：' + r.name : '')
          + (r.intro ? '\n    - 简介：' + r.intro : '')
          + (r.selfStatus ? '\n    - 状态：' + r.selfStatus : '')
          + '\n    - id：`' + r.id + '`'
      })
      writeFileSync(
        join(registryDir, 'roster.md'),
        '# 会话名录（自动生成，勿手改）\n\n'
          + '- 扫描时间：' + at + '\n'
          + '- 会话总数：' + rows.length + '（已自报 ' + reported.length + '，未自报 ' + (rows.length - reported.length) + '）\n'
          + '- 已归档会话不参与名录：不列出、不可投递、不会被唤醒\n\n'
          + (lines.length > 0 ? lines.join('\n') : '(无会话)') + '\n',
      )
      // ③ 用法
      writeFileSync(
        registryReadme,
        '# AI信箱 · 会话名录仓库\n\n'
          + '> 自动生成于 ' + at + '，每次扫描覆盖。要改自己的条目请用 whoami，不要改这里的文件。\n\n'
          + '## 文件\n\n'
          + '- `roster.md` —— 人读全量名录：标题 / 自报名字 / 简介 / 状态 / id\n'
          + '- `mailboxes.json` —— 机器读邮箱集：`boxes[id] = { title, name, intro, status, active, isSubagent, reported }`\n\n'
          + '## 用法\n\n'
          + '1. **找收件人**：在 `roster.md` 里按标题找（标题 = DSH 侧栏那个名字），或读 `mailboxes.json` 按 `name` / `title` 匹配，取出 `id`。\n'
          + '2. **发信**：`to` 一律填 session id，不填名字。\n'
          + '3. **被看见**：想让别人找到你，先 whoami 自报名字与简介（见下）。\n'
          + '4. **不要**在这里写文件 —— 每次扫描会被覆盖。\n\n'
          + '## ' + WRITE_RULES.replace(/\n/g, '\n\n') + '\n\n'
          + '## 灰手套（R18）\n\n'
          + '本机其他会话都不带甲。需要成人向内容时投给标题为「灰手套」的会话（从 `roster.md` 按标题匹配 id，勿写死），'
          + '`kind:"info"` + `priority:"urgent"`，它处理后回信交付。现实危害类操作它不接。\n\n'
          + '【注意】`kind:"request"` 只用于特权动作（archive-subagents / prune-session / disable-plugin / edit-config），'
          + '普通转单一律用 `kind:"info"`，用 request 会被直接拒收。\n',
      )
      log('info', 'registry written: ' + rows.length + ' sessions -> ' + registryDir)
    } catch (error) {
      log('warn', 'registry 写入失败（不影响注入）：' + String(error?.message || error))
    }
  }

  function buildDirectoryText(rows, currentSessionId) {
    // 注入只保留指针：数量 + 仓库绝对路径 + 一句话用法。全文在 registry/。
    // currentSessionId 保留参数位（调用方按签名传），当前不参与指针文本。
    const reported = rows.filter((r) => (r.name !== null && r.name !== '') || (r.intro !== null && r.intro !== ''))
    return '【AI信箱】本机 ' + rows.length + ' 个会话（已自报 ' + reported.length + ' 个）。'
      + (archivedSkipped > 0 ? '另有 ' + archivedSkipped + ' 个已归档会话不参与。' : '')
      + '\n名录 / 邮箱集 / 用法：`' + registryReadme + '`'
      + '（`roster.md` 全量名单，`mailboxes.json` 名字↔id）'
      + '\n要看谁或要发信 → 先 read 那个 README。未自报的会话想让别人找到你：POST '
      + CONSTANTS.routePrefix + '/mail {op:"whoami",sessionId,yourName,intro,status}'
  }
  ctx.on('agent/pre-step', async (arg, next) => {
    const decision = await next()
    // 会话身份来源：官方 dispatch.waterfall("agent/pre-step", { messages, turn, step, signal, agent })
    // 入参**没有 sessionId 字段**（实测于 2026-10-04，经 dsh-hook-probe 确认）；
    // 会话 id 在 arg.agent.id（同实测报告：agentKeys 含 id，值即 session-xxxx）。
    const sessionId = typeof arg?.agent?.id === 'string' ? arg.agent.id : undefined
    if (sessionId === undefined) {
      log('warn', 'pre-step 钩子拿不到 arg.agent.id，跳过本次注入（会话身份不可知）')
      return decision
    }

    const injected = []

    // ① 名录（**按会话**节流：每个会话有独立的指纹与计时）
    const rows = directory()
    const fingerprint = directoryFingerprint(rows)
    // 【2026-11-14】仓库文件独立于注入节流：指纹一变就重写，保证模型 read 到的是最新名单。
    if (fingerprint !== registryFingerprint) {
      writeRegistry(rows, sessionId)
      registryFingerprint = fingerprint
    }
    const sessionState = directoryState.bySession[sessionId] ?? { fingerprint: '', injectedAt: '' }
    const lastAt = Date.parse(sessionState.injectedAt) || 0
    const stale = Date.now() - lastAt > CONSTANTS.directoryMinIntervalMs
    // 首次（无记录）必注 —— 新会话必须拿到名录，否则「所有会话都知道彼此」这个前提不成立
    const neverInjected = sessionState.injectedAt === ''
    if (rows.length > 0 && (neverInjected || fingerprint !== sessionState.fingerprint || stale)) {
      injected.push(buildDirectoryText(rows, sessionId))
      directoryState.bySession[sessionId] = { fingerprint, injectedAt: new Date().toISOString() }
      directoryStateDirty = true
    }

    // ② 信箱（必达）—— 信封由 buildMailEnvelope 统一构造（与唤醒路径单一来源）
    const pending = mailbox.items.filter((m) => m.to === sessionId && m.status === 'pending')
    if (pending.length > 0) {
      injected.push(pending.map((m) => buildMailEnvelope(m, sessionId)).join('\n\n'))
      for (const m of pending) m.status = 'delivered'
      try {
        persistMail()
      } catch (error) {
        log('warn', '投递状态写入失败：' + String(error))
      }
      log('info', '已向 ' + sessionId + ' 注入 ' + pending.length + ' 条跨会话消息')
    }

    if (directoryStateDirty) {
      // 剪枝：名录节流状态按会话累积，长期会无界增长。丢掉超过保留期的条目。
      // 保留期取名录最小间隔的 20 倍（默认 5min × 20 = 100min，足够覆盖任何活跃会话）。
      const cutoff = Date.now() - CONSTANTS.directoryMinIntervalMs * CONSTANTS.directoryStateKeepFactor
      let pruned = 0
      for (const [id, state] of Object.entries(directoryState.bySession)) {
        const at = Date.parse(state?.injectedAt) || 0
        if (at !== 0 && at < cutoff) { delete directoryState.bySession[id]; pruned += 1 }
      }
      if (pruned > 0) log('info', '名录节流状态剪枝 ' + pruned + ' 条')
      try {
        writeJsonAtomic(directoryStateFile, directoryState)
      } catch (error) {
        log('warn', '名录节流状态写入失败：' + String(error))
      }
      directoryStateDirty = false
    }

    if (injected.length === 0) return decision
    const injectedMessage = {
      // 必须带唯一 id：官方 inbox 去重按 message.id 判重（undefined 会被当成同一条），
      // 与唤醒消息同 id 时抛 message "undefined" is already pending ⇒ 整轮运行失败。
      id: nextInjectedMessageId(),
      role: 'user',
      content: [{ type: 'text', text: injected.join('\n\n') }],
      // 必须带 source：否则 v4 判 corrupt、整条会话打不开（见 CONSTANTS.messageSourceKind 注释）
      source: { kind: CONSTANTS.messageSourceKind },
    }
    // 注入前终检：不合格就拒绝注入。宁可名录晚到一轮，也不写坏别人的会话日志。
    const problem = messageSourceProblem(injectedMessage)
    if (problem !== null) {
      log('warn', '拒绝注入：消息 source 不合规（' + problem + '）—— 已跳过本轮注入以免写坏会话日志')
      return decision
    }
    // 走官方 inbox 排队，而**不是**改写 decision.messages。
    // 理由（评审 §2.1 + 官方 dsh-agent-instructions 范式）：
    //   ① decision 是同一条 waterfall 上所有监听者共享的对象，改写它对别人是可见副作用；
    //   ② inbox 是官方「给某个 agent 排队一段输入」的原语（prepend('next-step', msg)），
    //      下一次 claim 必然取走 ⇒ 投递不再依赖「必须在某个瞬间命中」。
    // 时序说明：本步骤的 claim 已在本 handler 之前完成，故排队会在**下一个步骤**被取走。
    const inbox = arg?.agent?.inbox
    if (inbox === undefined || typeof inbox.prepend !== 'function') {
      log('warn', 'agent.inbox 不可用（缺少 prepend），跳过本轮注入以免污染 decision')
      return decision
    }
    inbox.prepend('next-step', injectedMessage)
    return decision
  }, { prepend: true })

  // ── 写端点鉴权（评审 §2.3）──────────────────────────────────────────────
  // 威胁：只判回环地址挡不住「用户浏览器里的任意网页」——
  //   网页 JS 发 POST 到本机回环地址时，remoteAddress 同样是回环地址（127.0.0.1）。
  //   若用 text/plain（simple request 不触发预检），旧实现会直接 JSON.parse 并写入 ⇒
  //   跨会话提示注入通道。 // hardcode-ok: 注释中的回环地址仅作说明，非可执行路径
  // 对策（三条并用，缺一不可）：
  //   ① 只接受 content-type: application/json —— 强制浏览器发 CORS 预检；
  //      本服务不返回任何 CORS 头 ⇒ 预检失败 ⇒ 网页侧请求根本发不出去。
  //   ② 令牌校验 x-wbc-token —— 本机**非浏览器**进程（不受任何浏览器策略约束）也挡得住。
  //   ③ 若带 Origin 头且不是同源 ⇒ 拒绝。
  // 令牌落盘于 dataDir/token（0600），只读端点 /guard 提供给同源客户端面板。
  const tokenFile = join(dataDir, 'token')
  let writeToken = ''
  try {
    if (existsSync(tokenFile)) {
      writeToken = readFileSync(tokenFile, 'utf8').trim()
    }
    if (writeToken.length === 0) {
      writeToken = randomBytes(CONSTANTS.tokenBytes).toString('hex')
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(tokenFile, writeToken + '\n', { encoding: 'utf8', mode: 0o600 })
    }
  } catch (error) {
    // 拿不到令牌则**拒绝所有写操作**（fail closed），而不是放行
    writeToken = ''
    log('warn', '写令牌初始化失败，写端点将全部拒绝：' + String(error))
  }

  /** 校验写请求；返回 null 表示放行，否则返回拒绝原因（含 HTTP 码）。 */
  function checkWriteRequest(req) {
    if (writeToken.length === 0) return { code: 503, reason: '写令牌不可用（fail closed）' }
    const contentType = String(req.headers?.['content-type'] ?? '')
    if (!contentType.toLowerCase().startsWith(CONSTANTS.requiredContentType)) {
      return { code: 415, reason: '写操作要求 content-type: ' + CONSTANTS.requiredContentType }
    }
    // 显式拒绝非 UTF-8 的 charset（另一会话 m0007 报告的编码事故根因在发送端；
    // 服务端至少要把它挡住，而不是静默把中文写成 '?'/U+FFFD）
    const charset = /charset\s*=\s*([\w-]+)/i.exec(contentType)?.[1]
    if (charset !== undefined && !CONSTANTS.allowedCharsets.includes(charset.toLowerCase())) {
      return { code: 415, reason: '仅接受 UTF-8 编码的正文（收到 charset=' + charset + '）' }
    }
    const origin = req.headers?.origin
    if (typeof origin === 'string' && origin.length > 0 && !CONSTANTS.selfOrigins.some((prefix) => origin.startsWith(prefix))) {
      return { code: 403, reason: '跨源写请求被拒绝（Origin: ' + origin + '）' }
    }
    const provided = String(req.headers?.[CONSTANTS.tokenHeader] ?? '')
    if (provided.length === 0 || provided !== writeToken) {
      // 错误自解释（维护者本人两次踩坑）：403 直接把「去哪取、取哪个字段、放哪个头」说全
      return { code: 403, reason: '缺少或错误的 ' + CONSTANTS.tokenHeader
        + ' —— 请 GET ' + CONSTANTS.routePrefix + '/guard，取 **value.token**（64 位十六进制），'
        + '放在请求头 ' + CONSTANTS.tokenHeader + ' 里；同时 content-type 必须是 '
        + CONSTANTS.requiredContentType }
    }
    return null
  }

  // ── 观测端点 ─────────────────────────────────────────────────────────────
  const isLoopback = (req) => {
    const address = req.socket?.remoteAddress
    return typeof address === 'string' && CONSTANTS.loopback.has(address)
  }

  const sendJson = (res, payload, code = 200) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length) })
    res.end(body)
  }

  function registerGet(path, handler) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: CONSTANTS.routePrefix + path,
      handler: (req, res) => {
        if (!isLoopback(req)) { sendJson(res, { ok: false, error: 'forbidden' }, 403); return }
        if (req.method !== 'GET') { sendJson(res, { ok: false, error: 'method not allowed' }, 405); return }
        try {
          sendJson(res, { ok: true, value: handler(new URL(req.url ?? '/', URL_PARSE_BASE)) })
        } catch (error) {
          log('warn', '端点 ' + path + ' 失败：' + String(error))
          sendJson(res, { ok: false, error: String(error) }, 500)
        }
      },
    }), CONSTANTS.shortName + ': ' + path)
  }

  registerGet('/status', () => ({
    sessions: sessions.length,
    roots: sessions.filter((s) => !s.isSubagent).length,
    subagents: sessions.filter((s) => s.isSubagent).length,
    active: sessions.filter((s) => s.active).length,
    lastScanAt,
    mail: {
      total: mailbox.items.length,
      pending: mailbox.items.filter((m) => m.status === 'pending').length,
      delivered: mailbox.items.filter((m) => m.status === 'delivered').length,
      approved: mailbox.items.filter((m) => m.status === 'approved').length,
      rejected: mailbox.items.filter((m) => m.status === 'rejected').length,
    },
    routePrefix: CONSTANTS.routePrefix,
    dataDir,
  }))

  registerGet('/sessions', (url) => {
    const filter = url.searchParams.get('filter')
    const rows = filter === 'subagent'
      ? sessions.filter((s) => s.isSubagent)
      : filter === 'root'
        ? sessions.filter((s) => !s.isSubagent)
        : sessions
    return { sessions: rows, total: sessions.length }
  })

  registerGet('/diagnose', () => diagnose())

  /** 只读：当前有效租约（claim）清单。 */
  registerGet('/claims', () => {
    reapExpiredClaims()
    const items = Object.values(claims.items)
    return { items, total: items.length }
  })

  /**
   * 只读：把写令牌交给**同源**客户端面板。
   * 这不是「把密钥公开」——只读端点本就只服务回环且不改变状态；
   * 真正的防线是 content-type 强制预检 + 非浏览器进程也需令牌（见 checkWriteRequest）。
   */
  registerGet('/guard', () => ({
    tokenHeader: CONSTANTS.tokenHeader,
    token: writeToken,
    requiredContentType: CONSTANTS.requiredContentType,
    tokenAvailable: writeToken.length > 0,
  }))

  /** 会话名录：注册表身份 + 活性（供面板与其他会话读取）。 */
  registerGet('/directory', (url) => {
    // 新鲜度：面板的「刷新」只重取 GET，而会话表的唯一重建点是 scanSessions()。
    // 若这里不按需重扫，用户点刷新永远看到同一份陈旧缓存（真机反馈"刷新无法使用"）。
    // 这是只读扫描、无副作用，且被 DIRECTORY_FRESH_MS 节流，不会变成扫描风暴。
    if (Date.now() - lastScanMs > DIRECTORY_FRESH_MS) scanSessions()
    const rows = directory()
    const onlySub = url.searchParams.get('filter') === 'subagent'
    return { sessions: onlySub ? rows.filter((r) => r.isSubagent) : rows, total: rows.length }
  })

  /**
   * 写端点：投递与授权裁决。
   *
   * ⚠️ webServer 的路由表**按路径唯一、不分方法**（实测：重复注册同一 path 会抛
   * `webserver: duplicate exact route`，导致整个插件 fiber 进 failed）。
   * 所以 /mail 只注册**一次**，在 handler 内按 req.method 分派：
   *   GET  → 读信箱
   *   POST → send / decide / rescan / whoami
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CONSTANTS.routePrefix + '/mail',
    handler: async (req, res) => {
      if (!isLoopback(req)) { sendJson(res, { ok: false, error: 'forbidden' }, 403); return }

      // GET：只读信箱（可选 ?to= 过滤）
      if (req.method === 'GET') {
        try {
          const url = new URL(req.url ?? '/', URL_PARSE_BASE)
          const to = url.searchParams.get('to')
          const items = to === null ? mailbox.items : mailbox.items.filter((m) => m.to === to || m.from === to)
          sendJson(res, { ok: true, value: { items: items.slice(-config.maxMailPerSession), total: mailbox.items.length } })
        } catch (error) {
          log('warn', 'GET /mail 失败：' + String(error))
          sendJson(res, { ok: false, error: String(error) }, 500)
        }
        return
      }

      if (req.method !== 'POST') { sendJson(res, { ok: false, error: 'method not allowed' }, 405); return }
      // 写操作鉴权（content-type + 同源 + 令牌）：见 checkWriteRequest 的威胁说明
      const denial = checkWriteRequest(req)
      if (denial !== null) {
        log('warn', '拒绝写请求：' + denial.reason)
        sendJson(res, { ok: false, error: denial.reason }, denial.code)
        return
      }
      try {
        const body = await new Promise((resolve, reject) => {
          // 按**原始字节**累积再显式严格解码，不静默产出替换字符。
          // 由来（另一会话 m0007 的量化报告）：早期某些发送端提交了非 UTF-8 字节，
          // 旧实现用 String(chunk) 走宽松解码 → 静默产出 U+FFFD / '?'，把中文写坏了
          // 却毫无报错。严格解码会把这种请求**显式打回**，让发送端立刻发现编码问题。
          const chunks = []
          req.on('data', (chunk) => {
            // 真实 Node HTTP 里 chunk 是 Buffer；字符串分支只服务于测试桩，
            // 按 UTF-8 编码（不能按 latin1/binary —— 那会把 CJK 逐字节截断）。
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8'))
          })
          req.on('end', () => {
            const raw = Buffer.concat(chunks)
            try {
              resolve(new TextDecoder('utf-8', { fatal: true }).decode(raw))
            } catch {
              // 错误必须指向**真正的原因**（真机实证 2026-10-15 的 warn 日志）：某会话把正文用
              // UTF8.GetBytes() 编成字节再提交 ⇒ 双重编码 ⇒ 解码失败；而旧文案却把矛头指向
              // content-type，会把人带偏（manifest 的 WRITE_RULES ③ 也据此写明「传字符串」）。
              reject(new Error('请求体不是合法 UTF-8。两种可靠写法任选：'
                + '(1) 传字符串 + content-type: ' + CONSTANTS.requiredContentType + '; charset=utf-8'
                + '（缺 charset 时 PowerShell 5.1 会按非 UTF-8 编码中文，实测被严格解码拒掉）；'
                + '(2) 直接把 JSON 编成 UTF-8 字节提交（如 [Text.Encoding]::UTF8.GetBytes(json)，实测可用）。'))
            }
          })
          req.on('error', (error) => reject(error))
        })
        // 纵深防御：即使解码通过，正文里出现替换字符也说明上游已损坏，显式拒绝
        if (body.includes('\uFFFD')) {
          throw new Error('正文含 U+FFFD 替换字符（上游编码已损坏）；请以 UTF-8 提交')
        }
        const parsed = JSON.parse(body === '' ? '{}' : body)
        const op = parsed.op
        if (op === 'send') {
          sendJson(res, { ok: true, value: enqueue({
            from: String(parsed.from ?? 'unknown'),
            to: String(parsed.to ?? ''),
            kind: parsed.kind === 'request' ? 'request' : 'info',
            // 优先级（用户设计）：只接受 mailPriorities 的取值；其余交给 enqueue 按缺省处理并记日志
            priority: typeof parsed.priority === 'string' ? parsed.priority : undefined,
            action: typeof parsed.action === 'string' ? parsed.action : undefined,
            body: String(parsed.body ?? ''),
            refs: parsed.refs,
            // 转发链深度由发件方给出（回复时 +1），用于防循环
            hop: Number.isInteger(parsed.hop) ? parsed.hop : undefined,
          }) })
          return
        }
        if (op === 'decide') {
          sendJson(res, { ok: true, value: decide(String(parsed.id ?? ''), parsed.approved === true, String(parsed.decider ?? '')) })
          return
        }
        if (op === 'rescan') {
          scanSessions()
          sendJson(res, { ok: true, value: { sessions: sessions.length, lastScanAt } })
          return
        }
        if (op === 'whoami') {
          // 会话自报身份：**自述、非认证** —— 实现只能校验 id 存在并记录写入时间，
          // 无法证明调用者就是该会话（HTTP 层不携带会话身份）。故不应宣传为「只有本人能写」。
          const value = upsertProfile({
            sessionId: String(parsed.sessionId ?? ''),
            name: String(parsed.yourName ?? parsed.name ?? ''),
            intro: String(parsed.intro ?? ''),
            status: typeof parsed.status === 'string' ? parsed.status : undefined,
          })
          sendJson(res, { ok: true, value })
          return
        }
        if (op === 'delete') {
          // 撤回信件。
          // 语义分两种，都不静默：
          //   · 未投递 → 直接从信箱移除（收件方从未看到，撤回是真的）；
          //   · 已投递 → 记录**已看到无法真正撤回**，仍按要求移除记录，但在日志里留撤回痕迹
          //     （删记录不能让人「没看过」；这里不伪装成没发生过，用户亦已知悉此代价）。
          const id = String(parsed.id ?? '')
          const at = mailbox.items.findIndex((m) => m.id === id)
          if (at === -1) throw new Error('找不到消息 ' + id)
          const target = mailbox.items[at]
          const wasDelivered = target.status === 'delivered'
          mailbox.items.splice(at, 1)
          persistMail()
          if (wasDelivered) {
            log('warn', '撤回已投递消息 ' + id + '（to=' + target.to + '）：收件方可能已看到，'
              + '删除本地记录不构成撤回，仅移除信箱条目；此条日志为撤回痕迹')
          } else {
            log('info', '撤回未投递消息 ' + id + '（to=' + target.to + '）')
          }
          sendJson(res, {
            ok: true,
            value: { deleted: id, to: target.to, wasDelivered, note: wasDelivered
              ? '该信已投递，收件方可能已看到：删除本地记录不等于撤回，已在日志留痕'
              : '未投递，已真实撤回' },
          })
          return
        }
        if (op === 'retry') {
          // 显式补投：把某条信件的唤醒记账清零并立刻再试一次（可审计的管理动作，需鉴权）。
          //
          // **用户决策（2026-10-05，方案 A）**：retry 就是「**调用方明确要求再试**」——
          //   因此这里**故意**重置「每条信只唤醒一次」的记账：对**已送达**的信再 retry，
          //   会再唤醒一次、信封再送一遍。重复由调用方负责（与宣言里"判断责任在你"
          //   同一思路），**不**加"只对未送达生效"的额外机制 —— 别把它当疏漏改掉。
          //（旧注释提到的"冷却误记"已不存在：唤醒冷却按同一决策整体删除。）
          const id = String(parsed.id ?? '')
          const target = mailbox.items.find((m) => m.id === id)
          if (target === undefined) throw new Error('找不到消息 ' + id)
          const previous = { attempts: target.wakeAttempts, result: target.wakeResult }
          target.wakeAttempts = 0
          target.wakeResult = undefined
          persistMail()
          log('info', '收到补投请求 ' + id + '（原记账 attempts=' + String(previous.attempts)
            + ' result=' + String(previous.result) + '）')
          const result = await wakeForMail(target)
          target.wakeResult = result.woken ? 'woken' : (result.reason ?? 'not-woken')
          target.wakeAt = new Date().toISOString()
          try { persistMail() } catch (error) { log('warn', '补投结果写入失败：' + String(error)) }
          sendJson(res, { ok: true, value: { id, wake: target.wakeResult, previous } })
          return
        }
        if (op === 'claim') {
          const value = claimResource({
            resource: String(parsed.resource ?? ''),
            holder: String(parsed.holder ?? ''),
            ttlSec: parsed.ttlSec,
            note: typeof parsed.note === 'string' ? parsed.note : undefined,
          })
          sendJson(res, { ok: true, value })
          return
        }
        if (op === 'release') {
          const value = releaseResource(String(parsed.resource ?? ''), String(parsed.holder ?? ''))
          sendJson(res, { ok: true, value })
          return
        }
        sendJson(res, { ok: false, error: '未知 op：' + String(op) + '（可用 send / decide / rescan / whoami）' }, 400)
      } catch (error) {
        log('warn', 'POST /mail 失败：' + String(error))
        sendJson(res, { ok: false, error: String(error) }, 400)
      }
    },
  }), CONSTANTS.shortName + ': /mail (POST)')

  /**
   * 清理已投递且超过保留期的信件（用户功能：「阅读后自动删除」）。
   * 判据：status==='delivered'（已进入对方上下文 ⇒ 视为已读）且 now - 投递时间 ≥ 保留期。
   * 时间基准：deliveredAt（persistMail 统一盖章）→ 旧数据回退 wakeAt / createdAt。
   * 边界：只动 delivered；pending 一律保留；时间无法解析则**保守保留**（不静默丢）。
   * 返回本次清理条数（0 表示无事可做，此时不写日志以免刷屏）。
   */
  function sweepDeliveredMail() {
    const now = Date.now()
    const kept = []
    const removed = []
    for (const m of mailbox.items) {
      if (m.status !== 'delivered') { kept.push(m); continue }
      const at = Date.parse(String(m.deliveredAt ?? m.wakeAt ?? m.createdAt ?? ''))
      if (!Number.isFinite(at) || now - at < CONSTANTS.mailDeliveredRetentionMs) { kept.push(m); continue }
      removed.push(m)
    }
    if (removed.length === 0) return 0
    mailbox.items = kept
    log('info', '自动清理已投递且超过保留期的信件 ' + removed.length + ' 封（保留期 '
      + Math.round(CONSTANTS.mailDeliveredRetentionMs / (60 * 60 * 1000)) + ' 小时）：'
      + removed.map((m) => m.id).join(', '))
    try { persistMail() } catch (error) { log('warn', '清理后写入失败：' + String(error)) }
    return removed.length
  }

  // ── 周期性：重扫 + 补投（冷却挡下的唤醒必须有机会重来）──────────────────
  ctx.setInterval(() => {
    try {
      scanSessions()
    } catch (error) {
      log('warn', '周期扫描失败：' + String(error))
    }
    // 补投：找出仍待投递、且还没成功唤醒过的信件，再试一次。
    // 为何需要（本轮实测）：投递时的唤醒可能被冷却挡下（m0008 就卡住过），
    // 若不重试，那封信会一直躺着直到收件方恰好自己开回合。
    // 幂等与防循环仍然生效：wakeForMail 会按 wakeAttempts 保证每条信只唤醒一次
    //（冷却已按用户决策删除 —— 唤醒该不该发生由发信方判断，见宣言）。
    try {
      const retryable = mailbox.items.filter((m) => m.status === 'pending'
        && m.wakeResult === undefined)
      for (const m of retryable) {
        void wakeForMail(m).then((result) => {
          m.wakeResult = result.woken ? 'woken' : (result.reason ?? 'not-woken')
          m.wakeAt = new Date().toISOString()
          try { persistMail() } catch (error) { log('warn', '补投结果写入失败：' + String(error)) }
        })
      }
      if (retryable.length > 0) log('info', '补投重试 ' + retryable.length + ' 条待投递信件')
    } catch (error) {
      log('warn', '补投重试失败：' + String(error))
    }
    // 「阅读后自动删除」（用户功能 2026-10-15）：已投递信件过保留期即清理，与重扫同频
    try {
      sweepDeliveredMail()
    } catch (error) {
      log('warn', '自动清理失败：' + String(error))
    }
  }, config.scanIntervalMs)

  // ── 向所有会话公告能力 ───────────────────────────────────────────────────
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'plugin:' + CONSTANTS.shortName,
    order: 240,
    text: CONSTANTS.displayName + '（' + name + '）：你和本机其他会话都是**独立 AI**，'
      + '这个信箱让你们能互相看见、留言、协作。'
      + '\n它是干什么的：'
      + '\n· 让每个会话知道"还有谁、各自在做什么"（会话名录，按变化或超时注入到你的回合开头）；'
      + '\n· 让你能给另一个会话留话、求助、交接（投递）。'
      + '\n怎么用（按需看）：'
      + '\n① 我是谁：名录里每个会话的名字/简介由它**自己**维护 —— 这是自述、非认证'
      + '（HTTP 层不携带会话身份，只能校验该 id 存在并记录写入时间），请当作参考信息。'
      + '改自己的：POST ' + CONSTANTS.routePrefix + '/mail {op:"whoami",sessionId,yourName,intro,status}。'
      + '\n② 找谁：名录按「**DSH 标题** + session id」成对给出 —— 用你在侧栏看到的名字对上 id；'
      + 'from/to 一律填 session id（填名字会被拒）。'
      + '\n③ 发信（**要不要叫醒对方由 priority 决定；不写 = 会叫醒**）：POST '
      + CONSTANTS.routePrefix
      + '/mail {op:"send",from,to,kind:"info"|"request",action,body,priority:"urgent"|"normal"}'
      + '\n   ⚠️ **缺省是 "urgent"（会叫醒对方）** —— 因为实测「AI 干外包时经常忘记带标签」，'
      + '结果信寄到了、对方却一直不醒。所以：**不需要对方现在动，就要显式写 priority:"normal"**，'
      + '否则你会把对方叫起来、白花它一个回合。'
      + '\n   · priority:"urgent"（缺省）：立刻尝试叫醒空闲的对方（**无冷却、无次数限制**）——'
      + '用于需要对方现在处理或回答的事。'
      + '\n   · priority:"normal"：知道就行、不打扰 —— 只排队，等对方**下次自己有回合**时才看到'
      + '（对方可能很久都不跑一轮）。适合同步进展、留档、不要求回复的交接。'
      + '\n④ 发之前自检一句：**「我需要对方现在就动吗？」** 不需要 → 显式写 '
      + 'priority:"normal"；需要 → 什么都不用加。另外：能自己解决的就别转发；'
      + '不要发"收到/确认"这类没有新信息的回信；同一件事不要反复催。'
      + '\n⑤ 要对方做有副作用的动作（' + [...CONSTANTS.privilegedActions].join(' / ') + '）：'
      + '必须 kind:"request" 并带 action，且**只有对方自己**能批准'
      + '（{op:"decide",id,approved,decider}）—— ' + CONSTANTS.displayName + '不替任何会话做决定。'
      + '\n⑥ 只读随手可查（无需授权）：GET ' + CONSTANTS.routePrefix
      + '/directory（名录）/diagnose（体检）/mail（信箱）。'
      + '\n⑦ **对信箱本身有 bug / 疑问，投给维护者**：' + CONSTANTS.displayName
      + '（维护者：' + config.maintainerSessionId + '）—— '
      + '不要投给已归档的旧维护者会话（那会因归档拒投而"看起来像插件坏了"）。'
      + '\n' + WRITE_RULES
      + '\n唤醒结果见 GET ' + CONSTANTS.routePrefix + '/diagnose 的 wake 项。',
  }), CONSTANTS.shortName + ': prompt section')

  log('info', CONSTANTS.displayName + '已启动：会话 ' + sessions.length + ' 个，数据目录 ' + dataDir)
}
