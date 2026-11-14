/**
 * 网课自动播放驱动 v2 —— 真实输入模拟版
 *
 * 与 v1 的区别（本次重写的核心）：
 *   v1 在页面里 dispatchEvent / el.click()  → 事件 isTrusted = false，平台一行代码就能识别
 *   v2 全部走 Playwright/CDP 的真实输入通道 → isTrusted = true，与真人点击在事件层无法区分
 *       · 鼠标：贝塞尔轨迹 + 抖动 + 变速，真实 mousemove/mousedown/mouseup
 *       · 键盘：真实 keydown/keyup（带随机按压时长）
 *       · 滚轮：真实 wheel 事件
 *       · 焦点：真实窗口（headless: false），周期性 bringToFront
 *   并且额外做了自动化指纹抹除（navigator.webdriver / chrome 对象 / plugins / toString）
 *
 * 运行前提：完全退出 Edge（profile 会被锁）
 *
 * 用法：
 *   node lesson_driver.mjs --url "<课程播放页URL>" [--from 1] [--rate 1.5] [--catalog "<选择器>"] [--keep-open]
 */

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL, fileURLToPath } from 'node:url';

// ======================= 常量区（改这里） =======================
// 脚本所在目录（必须用 fileURLToPath 解码，否则中文路径会变成 %E5%B7%A5... 字面量）
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

// 专用的自动化 profile（Edge 禁止在默认 User Data 目录上开调试端口；登录态存在这里）
const PROFILE_DIR = path.join(SCRIPT_DIR, '_edge_profile');

// 登录态备份：硬杀浏览器（Stop-Process / job kill）会让 Chromium 来不及把 cookie
// 落盘，重新启动就掉登录。这里在进入课程页后把 Cookies 备份一份，启动时若发现
// 当前 cookie 比备份旧就还原，避免反复扫码。
const COOKIE_FILE = path.join(PROFILE_DIR, 'Default', 'Network', 'Cookies');
const COOKIE_BAK = path.join(PROFILE_DIR, 'cookies.bak');

async function restoreCookies() {
  try {
    const bak = await fs.stat(COOKIE_BAK);
    let cur = null;
    try { cur = await fs.stat(COOKIE_FILE); } catch { /* 不存在则直接恢复 */ }
    if (!cur || bak.mtimeMs > cur.mtimeMs) {
      await fs.copyFile(COOKIE_BAK, COOKIE_FILE);
      log('已从备份还原登录态（cookies.bak）');
    }
  } catch { /* 没有备份，正常走扫码 */ }
}

async function backupCookies() {
  try {
    await fs.copyFile(COOKIE_FILE, COOKIE_BAK);
    log('登录态已备份到 cookies.bak');
  } catch (e) {
    log('登录态备份失败（不影响本次运行）:', e.message);
  }
}

// 目录项选择器：第一位是智慧树共享课实测值（`.clearfix.video` 共 148 个），其余为其它平台兜底
const CATALOG_SELECTORS = [
  '.clearfix.video',
  '.catalogue_title3',
  '[class*="catalog"] li',
  '[class*="chapter"] li',
  '[class*="directory"] li',
];

// 单节最长等待：按 30 分钟兜底（倍速后正常节 2~10 分钟）
const SECTION_TIMEOUT_MS = 30 * 60 * 1000;
// 视频状态轮询间隔
const POLL_MS = 3000;
// 等新 video 出现的超时
const VIDEO_APPEAR_TIMEOUT_MS = 30 * 1000;
// 存在感行为的基础间隔（真人不规律，所以每次加 ±40% 抖动）
const PRESENCE_BASE_MS = 20 * 1000;
// 拟人鼠标轨迹的步数范围
const MOVE_STEPS_MIN = 12;
const MOVE_STEPS_MAX = 28;
// 连续多久进度不动算卡住（轮询次数）
const STUCK_LIMIT = 10;

const log = (...a) => console.log('[driver]', ...a);
const jitter = (base) => Math.round(base * (0.6 + Math.random() * 0.8));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

// ======================= 反自动化指纹 =======================
// 在页面任何脚本执行前注入；这是唯一能骗过"检测脚本"的时机
export const STEALTH_INIT = () => {
  // ---- 统一 hook 注册表：所有被替换的函数登记在此，toString 据此伪装成 native ----
  const patched = new WeakSet();
  const mark = (fn) => { try { patched.add(fn); } catch { /* 忽略 */ } return fn; };
  const nativeToString = Function.prototype.toString;
  const fakeToString = mark(function toString() {
    if (patched.has(this)) return 'function () { [native code] }';
    return nativeToString.call(this);
  });
  Function.prototype.toString = fakeToString;

  // 1) navigator.webdriver：Playwright/Chromium 默认 true，是所有检测脚本第一眼看的地方
  try {
    Object.defineProperty(navigator, 'webdriver', {
      get: mark(function webdriver() { return undefined; }),
      configurable: true,
    });
  } catch { /* 某些环境不可重定义，忽略 */ }

  // 2) window.chrome：真实 Chrome/Edge 一定有，自动化环境常常是空的
  if (!window.chrome) {
    window.chrome = { runtime: {}, loadTimes: () => {}, csi: () => {}, app: { isInstalled: false } };
  }

  // 3) plugins / mimeTypes：无头或精简环境里通常是 0
  try {
    Object.defineProperty(navigator, 'plugins', {
      get: () => [
        { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      ],
      configurable: true,
    });
  } catch { /* 忽略 */ }

  // 4) languages：中文环境对齐，避免 en-US 与页面语言矛盾
  try {
    Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'], configurable: true });
  } catch { /* 忽略 */ }

  // 5) 硬件信息：让核数/内存看起来像真实笔电（避免极端值）
  try {
    const origQuery = window.navigator.permissions.query.bind(window.navigator.permissions);
    window.navigator.permissions.query = (params) => (
      params?.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission, onchange: null })
        : origQuery(params)
    );
  } catch { /* 忽略 */ }

  // 7) 硬件信息：让核数/内存看起来像真实笔电（避免极端值）
  try {
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8, configurable: true });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8, configurable: true });
  } catch { /* 忽略 */ }
};

// ======================= 拟人输入 =======================
class Human {
  constructor(page) {
    this.page = page;
    this.x = 400;   // 维护虚拟光标位置（Playwright 不提供查询）
    this.y = 300;
  }

  /** 贝塞尔曲线移动：起点→终点，路径带抖动，步长随机 */
  async moveTo(tx, ty) {
    const sx = this.x, sy = this.y;
    const steps = rand(MOVE_STEPS_MIN, MOVE_STEPS_MAX);
    // 控制点偏移，制造自然弧线
    const cx = sx + (tx - sx) * 0.5 + rand(-80, 80);
    const cy = sy + (ty - sy) * 0.5 + rand(-60, 60);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      const bx = mt * mt * sx + 2 * mt * t * cx + t * t * tx;
      const by = mt * mt * sy + 2 * mt * t * cy + t * t * ty;
      this.x = Math.round(bx + rand(-2, 2));
      this.y = Math.round(by + rand(-2, 2));
      await this.page.mouse.move(this.x, this.y);
      // 变速：起步和收尾慢，中间快
      await this.page.waitForTimeout(t < 0.2 || t > 0.8 ? rand(8, 22) : rand(2, 8));
    }
  }

  /** 真实点击：移动到位再按下抬起，事件 isTrusted = true */
  async click(tx, ty) {
    await this.moveTo(tx, ty);
    await this.page.waitForTimeout(rand(60, 180));
    await this.page.mouse.down();
    await this.page.waitForTimeout(rand(40, 120));
    await this.page.mouse.up();
  }

  /** 点击 DOM 元素（用元素中心坐标走真实鼠标，而不是 el.click()） */
  async clickElement(handle) {
    const box = await handle.boundingBox();
    if (!box) return false;
    await this.click(box.x + box.width / 2, box.y + box.height / 2);
    return true;
  }

  /** 真实按键，带随机按压时长 */
  async key(keyName) {
    await this.page.keyboard.down(keyName);
    await this.page.waitForTimeout(rand(50, 160));
    await this.page.keyboard.up(keyName);
  }

  /** 真实滚轮 */
  async wheel(dy) {
    await this.page.mouse.wheel(0, dy);
  }

  /** 存在感行为：随机在页面上做点无害动作 */
  async presence() {
    const vw = this.page.viewportSize() ?? { width: 1280, height: 800 };
    const roll = Math.random();
    if (roll < 0.55) {
      // 鼠标微移（模拟看视频时的无意识移动）
      await this.moveTo(rand(200, vw.width - 200), rand(150, vw.height - 200));
    } else if (roll < 0.75) {
      // 轻微滚动
      await this.wheel(rand(-120, 120));
    } else if (roll < 0.9) {
      // 按一下无害键（Shift 不触发任何快捷键）
      await this.key('Shift');
    } else {
      // 什么都不做（真人也常常发呆）
    }
  }
}

// ======================= 页面工具 =======================
async function findFrameWithVideo(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        if (await frame.evaluate(() => !!document.querySelector('video'))) return frame;
      } catch { /* 跨域 frame 访问不到，跳过 */ }
    }
    await page.waitForTimeout(500);
  }
  return null;
}

/** 在 frame 上装播放控制（只做静音/播放/弹窗探测；倍速走 UI 点击，见 setSpeedViaUI） */
async function installPlayerControl(frame, rate) {
  await frame.evaluate((r) => {
    window.__RATE = r;
    window.__CTRL = {
      apply() {
        const v = document.querySelector('video');
        if (!v) return null;
        try { v.muted = true; } catch { /* 忽略 */ }
        // 注意：不在这里设 playbackRate —— 智慧树会检测超范围倍速并弹「检测到异常脚本」
        if (v.paused) v.play().catch(() => { /* 浏览器可能拦截 */ });
        return { t: v.currentTime, d: v.duration || 0, rate: v.playbackRate, paused: v.paused };
      },
      // 反制弹窗/异常脚本提示的检测
      anomaly() {
        const txt = document.body.innerText || '';
        if (/检测到异常脚本|关闭插件后/.test(txt)) return 'anomaly-script';
        return null;
      },
      // 智慧树弹题对话框（AI助教出题）：容器 #playTopic-dialog
      // 平台要求「必须先作答才能关闭」。选项是自定义 li（非原生 input），且每点一次
      // Vue 会重建 DOM，所以不能用"文本/选中状态"作进度依据 —— 改用独立计数器：
      //   依次点第 0,1,2…N-1 个选项 → 全部点完再点关闭 → 弹窗消失时计数器归零。
      topicDialog() {
        const dlg = document.querySelector('#playTopic-dialog');
        if (!dlg) { window.__TOPIC_IDX = 0; window.__TOPIC_GUARD = 0; return null; }
        const box = dlg.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) { window.__TOPIC_IDX = 0; window.__TOPIC_GUARD = 0; return null; }

        const center = (el) => {
          const r = el.getBoundingClientRect();
          return (r.width > 0 && r.height > 0) ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
        };

        // 选项：以 "A." / "B、" 这类前缀识别，排除分页器
        const opts = [...dlg.querySelectorAll('.topic-item, .topic li, ul > li, .radio li, label')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const txt = (el.textContent || '').trim();
            return r.width > 0 && r.height > 18 && txt.length > 2 && /^[A-D][.、．]/.test(txt);
          });

        window.__TOPIC_GUARD = (window.__TOPIC_GUARD || 0) + 1;
        const idx = window.__TOPIC_IDX || 0;

        // ① 依次点选项
        if (idx < opts.length) {
          const pos = center(opts[idx]);
          window.__TOPIC_IDX = idx + 1;
          if (pos) return { ...pos, text: `[答题] 勾选 ${idx + 1}/${opts.length}` };
        }

        // ② 全部点完 → 点关闭
        const btn = dlg.querySelector('.close-btn, .btn, button');
        const pos = btn ? center(btn) : null;
        if (pos) {
          window.__TOPIC_IDX = 0;
          return { ...pos, text: `[答题] 已勾 ${opts.length} 项，点关闭` };
        }

        // ③ 兜底：反复点不掉（超过 40 次交互），说明这题必须答对，交给外层刷新跳过
        if (window.__TOPIC_GUARD > 40) {
          window.__TOPIC_IDX = 0;
          window.__TOPIC_GUARD = 0;
          return { ...center(dlg), text: '[答题] 卡住，标记刷新' };
        }
        return null;
      },

      // 只返回"可疑弹窗按钮"的坐标，点击交给外部真实鼠标
      findPrompt() {
        const DANGER = ['退出', '结束学习', '提交', '交卷', '关闭学习', '关闭课程'];
        const rectOf = (el) => {
          const rc = el.getBoundingClientRect();
          if (rc.width <= 0 || rc.height <= 0) return null;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return null;
          if (rc.top < 40 || rc.bottom > innerHeight - 20) return null;
          return { x: rc.x + rc.width / 2, y: rc.y + rc.height / 2 };
        };
        const okText = (t) => t && t.length <= 12 && !DANGER.some((k) => t.includes(k));

        // ① 最高优先：智慧树弹题对话框
        const topic = this.topicDialog();
        if (topic) return topic;

        // ① 优先：AI 助教出题弹窗（会挡住播放器导致进度停滞），点它的「关闭」/「×」
        for (const box of document.querySelectorAll('div,section')) {
          const txt = box.innerText || '';
          if (txt.length > 1200) continue;
          if (!/AI助教|出题|巩固知识点/.test(txt)) continue;
          for (const el of box.querySelectorAll('button,a,span,div')) {
            const t = (el.textContent || '').trim();
            if (t !== '关闭' && t !== '×' && t !== '✕' && t !== '关闭弹窗') continue;
            if (!okText(t)) continue;
            const pos = rectOf(el);
            if (pos) return { ...pos, text: `[AI助教] ${t}` };
          }
        }

        // ② 通用：继续学习 / 我知道了 这类提示
        const KW = ['继续学习', '继续观看', '继续播放', '我知道了', '知道了', '我还在', '还在学习'];
        for (const el of document.querySelectorAll('button,a,div[role="button"],span[class*="btn"],.btn')) {
          const t = (el.textContent || '').trim();
          if (!okText(t)) continue;
          if (!KW.some((k) => t.includes(k))) continue;
          const pos = rectOf(el);
          if (pos) return { ...pos, text: t };
        }
        return null;
      },
      // 倍速按钮坐标（智慧树 .speedList 里是 1.0 / 1.25 / 1.5 三档）
      speedButtonPos(r) {
        const el = document.querySelector(`.speedList [rate="${r}"]`)
          || document.querySelector(`.speedList [rate="${Number(r).toFixed(1)}"]`);
        if (!el) return null;
        // 倍速菜单常被嵌套隐藏（父级 display:none / opacity:0 / visibility:hidden），
        // 不逐级打开的话元素虽然存在、坐标却是 0×0，真实鼠标点不到。
        let p = el;
        while (p && p !== document.body) {
          if (p.style) {
            p.style.display = 'block';
            p.style.visibility = 'visible';
            p.style.opacity = '1';
          }
          p = p.parentElement;
        }
        const b = el.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) return null;
        // 坐标在视口外就放弃这一轮（下一轮再试）
        if (b.y < 0 || b.y + b.height > innerHeight) return null;
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      },
    };
  }, rate);
}

/** 通过点击播放器 UI 设置倍速（平台允许的唯一安全方式），带验证与重试 */
async function setSpeedViaUI(frame, human, rate) {
  const readRate = () => frame.evaluate(() => document.querySelector('video')?.playbackRate ?? null).catch(() => null);

  // 路径 A：video.js 菜单（新版智慧树）—— 先点 .vjs-playback-rate 展开，再点档位项
  const tryVideoJs = async () => {
    const btn = await frame.evaluate(() => {
      const el = document.querySelector('.vjs-playback-rate')
        || document.querySelector('.vjs-playback-rate .vjs-button')
        || document.querySelector('[title*="倍速"]')
        || document.querySelector('[class*="playback-rate"]');
      if (!el) return null;
      el.style.display = 'block';
      const r = el.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    }).catch(() => null);
    if (!btn) return 'no-button';
    await human.click(btn.x, btn.y);
    await new Promise((r) => setTimeout(r, 900));

    const item = await frame.evaluate((want) => {
      const nodes = [...document.querySelectorAll('.vjs-menu-item, .vjs-menu li, [class*="speed"] li')];
      const target = nodes.find((el) => {
        const t = (el.textContent || '').trim();
        return t === `${want}x` || t === String(want) || t.startsWith(String(want));
      });
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (target.textContent || '').trim() } : null;
    }, rate).catch(() => null);
    if (!item) return 'no-item';
    await human.click(item.x, item.y);
    await new Promise((r) => setTimeout(r, 1000));
    log(`  [video.js 路径] 点了「${item.text}」`);
    return 'ok';
  };

  // 路径 B：旧版 .speedList 自定义菜单
  // 只允许真实鼠标点击：实测 DOM 的 el.click()（isTrusted=false）能设上倍速，
  // 但平台会立刻判定「检测到异常脚本」并弹窗 —— 得不偿失，这里绝不用。
  const trySpeedList = async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const pos = await frame.evaluate((r) => window.__CTRL?.speedButtonPos?.(r) ?? null, rate).catch(() => null);
      if (!pos) {
        // 元素还没显示出来，等一拍再试（首帧布局未完成时坐标不可用）
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      await human.click(pos.x, pos.y);
      await new Promise((r) => setTimeout(r, 900));
      const now = await readRate();
      if (now != null && Math.abs(now - rate) < 0.01) {
        log(`  [speedList 真实点击] 生效（第 ${attempt} 次）`);
        return 'ok-real';
      }
      log(`  [speedList 真实点击] 第 ${attempt} 次未生效，当前 ${now}x`);
      await new Promise((r) => setTimeout(r, 600));
    }
    return 'no-effect';
  };

  for (let i = 1; i <= 2; i++) {
    const cur = await readRate();
    if (cur != null && Math.abs(cur - rate) < 0.01) {
      log(`倍速已是 ${cur}x`);
      return true;
    }
    const a = await tryVideoJs();
    let now = await readRate();
    if (now != null && Math.abs(now - rate) < 0.01) { log(`倍速设置成功 → ${now}x（第 ${i} 轮 video.js）`); return true; }

    const b = await trySpeedList();
    now = await readRate();
    if (now != null && Math.abs(now - rate) < 0.01) { log(`倍速设置成功 → ${now}x（第 ${i} 轮 speedList）`); return true; }

    log(`  第 ${i} 轮未生效（video.js=${a}, speedList=${b}, 当前 ${now}x）`);
  }
  log(`注意：两轮都没设上 ${rate}x，保持平台默认倍速`);
  return false;
}

// ======================= 主流程 =======================
function parseArgs(argv) {
  const out = { from: 1, rate: 1.5, keepOpen: false, only: 0 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') out.url = argv[++i];
    else if (a === '--from') out.from = Number(argv[++i]);
    else if (a === '--rate') out.rate = Number(argv[++i]);
    else if (a === '--catalog') out.catalog = argv[++i];
    else if (a === '--only') out.only = Number(argv[++i]);   // 只跑 N 节（验证用）
    else if (a === '--trace') out.trace = true;              // 抓进度上报请求，验证倍速是否被服务端接受
    else if (a === '--keep-open') out.keepOpen = true;
  }
  if (!out.url) {
    console.error('缺少 --url');
    process.exit(1);
  }
  // 智慧树播放器只提供 1.0 / 1.25 / 1.5 三档；实测直接设 3x 会立即弹「检测到异常脚本」。
  // 这是平台侧硬限制（来源：现场探测 .speedList 档位 + 3x 触发反制的实测结果）
  const PLATFORM_MAX_RATE = 1.5;
  if (out.rate > PLATFORM_MAX_RATE) {
    log(`注意：${out.rate}x 超过平台上限 ${PLATFORM_MAX_RATE}x，自动降级为 ${PLATFORM_MAX_RATE}x`);
    out.rate = PLATFORM_MAX_RATE;
  }
  return out;
}

async function run() {
  const args = parseArgs(process.argv);
  log('自动化 profile:', PROFILE_DIR);
  log('目标倍速:', args.rate);
  await restoreCookies();

  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: 'msedge',
      headless: false,
      viewport: null,           // 用真实窗口尺寸，避免"视口与屏幕不符"的指纹
      // 保留 Playwright 默认的 --no-sandbox：实测移除后 Edge 容易"意外关闭"崩溃。
      // 代价只是窗口顶部一条"不受支持的标志"提示条，不影响自动化。
      args: [
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=CalculateNativeWinOcclusion',
        '--autoplay-policy=no-user-gesture-required',
        '--start-maximized',
      ],
    });
  } catch (e) {
    console.error('启动失败:', e.message);
    console.error('常见原因：Edge 未完全退出，profile 被锁。');
    process.exit(1);
  }

  // 反检测脚本必须在本导航前注入
  await context.addInitScript(STEALTH_INIT);

  const page = context.pages()[0] ?? await context.newPage();
  const human = new Human(page);

  // --trace：抓学习进度上报，用来判断服务端是否按「视频内时长」记账（即倍速是否真生效）
  if (args.trace) {
    page.on('request', (req) => {
      const u = req.url();
      if (!/zhihuishu|polymas/.test(u)) return;
      if (!/progress|learn|study|save|log|heartbeat|record|report/i.test(u)) return;
      const body = req.postData();
      log('[net→]', req.method(), u.replace(/^https?:\/\//, '').slice(0, 110));
      if (body) log('       body:', body.slice(0, 300));
    });
    page.on('response', async (res) => {
      const u = res.url();
      if (!/progress|learn|study|save|log|heartbeat|record|report/i.test(u)) return;
      try {
        const text = await res.text();
        log('[net←]', res.status(), text.slice(0, 220));
      } catch { /* 响应体不可读（重定向/二进制），忽略 */ }
    });
  }

  await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  // 页面可能被 JS 重定向到登录页。
  // 判断"已进课程页"不能只看 URL：goto 后 URL 会短暂是目标地址但内容仍是登录页。
  // 因此以「页面上出现课程目录项」为准（登录页没有 .clearfix.video）。
  // 另外扫码二维码只有约 1 分钟有效期，所以等待期间定期刷新拿新码。
  const LOGIN_WAIT_MS = 10 * 60 * 1000;
  const QR_REFRESH_MS = 30 * 1000;   // 二维码刷新间隔：低于其约 1 分钟的有效期
  const loginDeadline = Date.now() + LOGIN_WAIT_MS;
  let stable = false;
  let lastReload = Date.now();
  while (Date.now() < loginDeadline) {
    let ready = false;
    let onLogin = false;
    try {
      const url = page.url();
      onLogin = /login\.|passport\./i.test(url);
      if (!onLogin) {
        ready = await page.evaluate(
          () => document.querySelectorAll('.clearfix.video, .catalogue_title').length > 0,
        ).catch(() => false);
      }
    } catch { /* 导航中，下一轮再试 */ }
    if (ready) { stable = true; break; }

    // 仍在登录页 → 定期刷新，保证二维码始终新鲜
    if (onLogin && Date.now() - lastReload > QR_REFRESH_MS) {
      log('刷新登录页（换新二维码，旧码约 1 分钟过期）');
      try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);
        lastReload = Date.now();
      } catch { /* 刷新失败下一轮再试 */ }
      continue;
    }

    log('等待扫码登录…（二维码每 30 秒自动刷新）');
    try { await page.waitForTimeout(3000); } catch { break; }
  }
  if (!stable) {
    log('登录未完成或课程页没加载出来，退出（窗口保留）');
    if (!args.keepOpen) await context.close();
    process.exit(3);
  }
  log('已进入课程页');
  await backupCookies();
  // 登录后常常落在首页，回到目标课程页
  try {
    await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(4000);
    log('课程页 URL:', page.url());
  } catch (e) {
    log('重新进入课程页失败:', e.message);
  }

  // 找目录项（页面可能在导航，每次取都容忍失败）
  const selectors = args.catalog ? [args.catalog] : CATALOG_SELECTORS;
  let items = [];
  const dirDeadline = Date.now() + 3 * 60 * 1000;
  while (Date.now() < dirDeadline) {
    for (const sel of selectors) {
      try {
        const found = await page.$$(sel);
        if (found.length >= 2) { items = found; log(`目录项 ${found.length} 个（${sel}）`); break; }
      } catch { /* 导航导致执行上下文销毁，下一轮重试 */ }
    }
    if (items.length) break;
    try { await page.waitForTimeout(2000); } catch { break; }
  }
  if (!items.length) {
    console.error('找不到目录项：把目录条目的 HTML 结构发我，我加选择器');
    if (!args.keepOpen) await context.close();
    process.exit(2);
  }

  let done = 0, failed = 0;
  let presenceAt = Date.now() + jitter(PRESENCE_BASE_MS);

  for (let i = args.from - 1; i < items.length; i++) {
    if (args.only && (i - (args.from - 1)) >= args.only) {
      log(`达到 --only ${args.only} 节上限，停止`);
      break;
    }
    log(`\n===== 第 ${i + 1}/${items.length} 节 =====`);
    try {
      // 真实鼠标点击目录项
      const clicked = await human.clickElement(items[i]);
      if (!clicked) { log('目录项不可见，跳过'); failed++; continue; }
      await page.waitForTimeout(rand(2000, 4000));

      const frame = await findFrameWithVideo(page, VIDEO_APPEAR_TIMEOUT_MS);
      if (!frame) { log('本节没有 video，跳过'); failed++; continue; }
      await installPlayerControl(frame, args.rate);
      // 倍速必须通过点播放器 UI 设置（直接改属性会被判异常脚本）
      await setSpeedViaUI(frame, human, args.rate);

      // 记录本节标题：刷新后目录会重排，索引 i 会错位点到第 1 项（课程导入），
      // 必须靠标题重新定位本节。
      const curTitle = ((await items[i].textContent().catch(() => '')) || '')
        .replace(/\s+/g, ' ').trim().slice(0, 60);
      log(`本节标题: ${curTitle || '(空)'}`);

      const startedAt = Date.now();
      let lastT = -1, stuck = 0, speedRetries = 0;
      while (Date.now() - startedAt < SECTION_TIMEOUT_MS) {
        // 保持窗口在前台（真实焦点，不做 visibility hack）
        if (Date.now() - presenceAt > jitter(PRESENCE_BASE_MS)) {
          presenceAt = Date.now();
          await page.bringToFront().catch(() => {});
          await human.presence();
        }

        const st = await frame.evaluate(() => window.__CTRL?.apply?.() ?? null).catch(() => null);
        const prompt = await frame.evaluate(() => window.__CTRL?.findPrompt?.() ?? null).catch(() => null);
        // 反制弹窗检测：一旦出现「检测到异常脚本」，刷新重进本节（不要硬刚）
        const anomaly = await frame.evaluate(() => window.__CTRL?.anomaly?.() ?? null).catch(() => null);
        if (anomaly) {
          log(`检测到平台反制弹窗（${anomaly}），刷新并重新定位本节`);
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await page.waitForTimeout(rand(5000, 8000));
          // 同 stuck 分支：刷新后必须重新点击本节，否则会播回第一节
          for (const sel of selectors) {
            try { const again = await page.$$(sel); if (again.length >= 2) { items = again; break; } } catch { /* 导航中 */ }
          }
          // 同上：刷新后目录重排，按标题重新定位，不用旧索引
          let tgt = null;
          for (const el of items) {
            const t2 = ((await el.textContent().catch(() => '')) || '')
              .replace(/\s+/g, ' ').trim().slice(0, 60);
            if (t2 && t2 === curTitle) { tgt = el; break; }
          }
          if (tgt) {
            await human.clickElement(tgt).catch(() => {});
            await page.waitForTimeout(rand(2500, 4000));
          } else {
            log(`刷新后找不到本节「${curTitle}」，跳过（避免误点第 1 项）`);
            break;
          }
          const f2 = await findFrameWithVideo(page, VIDEO_APPEAR_TIMEOUT_MS);
          if (f2) {
            await installPlayerControl(f2, args.rate);
            await setSpeedViaUI(f2, human, args.rate);
          }
          lastT = -1;
          continue;
        }
        if (prompt) {
          log('发现提示按钮:', prompt.text, '→ 真实点击');
          await human.click(prompt.x, prompt.y);
          await page.waitForTimeout(rand(800, 1600));
          // 关掉弹窗后主动确保视频继续播（否则会停在原处触发"进度停滞"）
          await frame.evaluate(() => {
            const v = document.querySelector('video');
            if (v && v.paused) v.play().catch(() => {});
          }).catch(() => {});
        }

        if (st) {
          // 倍速补设：刚切节时播放器控制条未就绪，容易点空。等视频真正播起来后再试。
          if (st.rate != null && Math.abs(st.rate - args.rate) > 0.01
              && speedRetries < 3 && Date.now() - startedAt > 15000) {
            speedRetries += 1;
            log(`补设倍速（第 ${speedRetries} 次，当前 ${st.rate}x）`);
            await setSpeedViaUI(frame, human, args.rate);
          }
          if (st.t > lastT + 0.5) { stuck = 0; lastT = st.t; } else { stuck++; }
          // 第一次判停滞就打现场：区分「视频卡流」与「被弹窗暂停后没恢复播放」
          if (stuck === 1) {
            log(`停滞诊断: t=${st.t?.toFixed(1)} d=${st.d?.toFixed(1)} rate=${st.rate} paused=${st.paused}`);
          }
          if (st.d > 0 && st.t >= st.d - 1.5) {
            log(`完成 ${Math.round(st.t)}s / ${Math.round(st.d)}s`);
            done++;
            break;
          }
          if (stuck >= STUCK_LIMIT) {
            log(`进度停滞在 ${Math.round(st.t)}s，刷新并重新定位本节`);
            stuck = 0;
            await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(rand(4000, 7000));
            // 关键：刷新后页面会回到第一节，必须重新点击目标目录项，
            // 否则会一直播「课程导入」并把它误判成本节完成。
            for (const sel of selectors) {
              try { const again = await page.$$(sel); if (again.length >= 2) { items = again; break; } } catch { /* 导航中 */ }
            }
            // 刷新后目录重排，索引 i 会错位点到第 1 项（课程导入）→ 必须按标题定位
            let target = null;
            for (const el of items) {
              const t2 = ((await el.textContent().catch(() => '')) || '')
                .replace(/\s+/g, ' ').trim().slice(0, 60);
              if (t2 && t2 === curTitle) { target = el; break; }
            }
            if (target) {
              const recliked = await human.clickElement(target).catch(() => false);
              log(recliked ? '已重新点击本节目录项（按标题）' : '重新点击失败，可能目录未就绪');
              await page.waitForTimeout(rand(2500, 4000));
            } else {
              log(`刷新后目录里找不到本节「${curTitle}」，跳过（避免误点第 1 项打转）`);
              break;
            }
            const f2 = await findFrameWithVideo(page, VIDEO_APPEAR_TIMEOUT_MS);
            if (f2) {
              await installPlayerControl(f2, args.rate);
              await setSpeedViaUI(f2, human, args.rate);
            }
            lastT = -1;   // 重置进度基准，避免用旧值判断完成
            continue;
          }
        }
        await page.waitForTimeout(POLL_MS);
      }
    } catch (e) {
      log('本节异常:', e.message);
      failed++;
    }
    // 切节后目录可能重渲染，重新取
    for (const sel of selectors) {
      const again = await page.$$(sel);
      if (again.length >= 2) { items = again; break; }
    }
  }

  log(`\n完成 ${done} 节 / 异常 ${failed} 节`);
  if (!args.keepOpen) await context.close();
}

// 模块入口保护：被 import 时（如指纹自检脚本）不自动启动
const isDirectRun = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  run().catch((e) => { console.error('驱动异常:', e); process.exit(1); });
}
