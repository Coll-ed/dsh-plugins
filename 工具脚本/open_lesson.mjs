/**
 * 打开课程页 + 等登录 + 抓真实 DOM 结构（诊断用）
 *
 * 流程：
 *   1. 用你的 Edge profile 启动（登录态若在，直接进课程页）
 *   2. 若跳登录页，打印提示并等待你完成登录（最多 8 分钟）
 *   3. 进入课程页后截图 + dump 目录结构 / video / OCS 注入状态
 *   4. 浏览器保持打开（脚本挂起），方便继续操作
 *
 * 运行：node open_lesson.mjs --url "<课程页URL>"
 */

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { STEALTH_INIT } from './lesson_driver.mjs';

// 脚本所在目录：必须用 fileURLToPath 解码，否则中文路径会变成 %E5%B7%A5... 这种字面量
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

// 专用的自动化 profile 目录。
// 不能用默认的 Edge User Data：Edge/Chrome 禁止在默认数据目录上开 DevTools 调试端口
// （报错 "DevTools remote debugging requires a non-default data directory"）。
// 这个目录登录一次后长期复用，Cookie 就在里面。
const PROFILE_DIR = path.join(SCRIPT_DIR, '_edge_profile');
const SHOT_DIR = path.join(SCRIPT_DIR, 'shots');

// 等待手动登录的最长时间：8 分钟（足够扫码 + 机构登录）
const LOGIN_WAIT_MS = 8 * 60 * 1000;
const POLL_MS = 3000;
// 进入课程页后等待异步渲染
const SETTLE_MS = 6000;

const log = (...a) => console.log('[open]', ...a);

const urlIdx = process.argv.indexOf('--url');
const targetUrl = urlIdx > -1 ? process.argv[urlIdx + 1] : null;
if (!targetUrl) { console.error('缺少 --url'); process.exit(1); }

await fs.mkdir(SHOT_DIR, { recursive: true });

log('启动 Edge（专用自动化 profile）…');
log('profile 目录:', PROFILE_DIR);
const context = await chromium.launchPersistentContext(PROFILE_DIR, {
  channel: 'msedge',
  headless: false,
  viewport: null,
  // 保留 --no-sandbox：实测移除后 Edge 会"意外关闭"（渲染进程崩溃）
  args: ['--start-maximized', '--autoplay-policy=no-user-gesture-required'],
});
await context.addInitScript(STEALTH_INIT);

const page = context.pages()[0] ?? await context.newPage();
await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
log('已导航，当前 URL:', page.url());

// ---- 等登录 ----
// 注意：goto 之后页面常常先返回课程页 URL，再由 JS 重定向到登录页，
// 所以不能只判断一次；用 waitForFunction 持续观察，直到 URL 不再指向登录域。
log('等待登录态确认（若显示登录页，请在窗口里完成登录）…');
const deadline = Date.now() + LOGIN_WAIT_MS;
let loggedIn = false;
try {
  await page.waitForFunction(
    () => !/login\.zhihuishu|passport\.|login\./i.test(location.href),
    { timeout: LOGIN_WAIT_MS, polling: POLL_MS },
  );
  loggedIn = true;
} catch {
  loggedIn = false;
}

if (!loggedIn) {
  log('等待超时，仍在登录页。浏览器保持打开，登录完再叫我。');
} else {
  log('登录态确认，重新导航到课程页…');
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(SETTLE_MS);
  log('当前 URL:', page.url());
}

await page.bringToFront().catch(() => {});

// ---- dump 结构 ----
const dump = await page.evaluate(() => {
  const out = {
    url: location.href,
    title: document.title,
    videos: document.querySelectorAll('video').length,
    iframes: [...document.querySelectorAll('iframe')].map((f) => f.src).filter(Boolean).slice(0, 5),
    // OCS 是否注入
    ocsGlobals: Object.keys(window).filter((k) => /ocs/i.test(k)).slice(0, 10),
    ocsNodes: [...document.querySelectorAll('[class*=ocs],[id*=ocs]')]
      .map((e) => `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 40)}#${e.id}`).slice(0, 10),
    shadowHosts: [...document.querySelectorAll('*')].filter((e) => e.shadowRoot)
      .map((e) => e.tagName.toLowerCase()).slice(0, 8),
    // 目录候选：统计命中数最多的 class
    classHits: {},
  };

  // 统计所有 class 里含关键词的元素数量，找出真正的目录容器
  const kw = ['catalog', 'chapter', 'section', 'lesson', 'video', 'list', 'item', 'menu', 'clearfix', 'study'];
  const counts = {};
  for (const el of document.querySelectorAll('*')) {
    const cls = typeof el.className === 'string' ? el.className : '';
    if (!cls) continue;
    for (const k of kw) {
      if (cls.toLowerCase().includes(k)) {
        const key = `.${cls.trim().split(/\s+/).slice(0, 2).join('.')}`;
        counts[key] = (counts[key] || 0) + 1;
      }
    }
  }
  out.classHits = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  // 目录项：找出文本里带时间格式(00:00:00)的元素，其父元素很可能就是目录列表
  const timeRe = /\d{1,2}:\d{2}(:\d{2})?/;
  const timeNodes = [...document.querySelectorAll('div,li,span,p')]
    .filter((e) => e.children.length <= 3 && timeRe.test(e.textContent || '') && (e.textContent || '').length < 40)
    .slice(0, 12);
  out.timeItems = timeNodes.map((e) => ({
    tag: e.tagName.toLowerCase(),
    cls: String(e.className).slice(0, 50),
    parentCls: String(e.parentElement?.className || '').slice(0, 50),
    text: (e.textContent || '').trim().slice(0, 30),
  }));

  out.bodyText = (document.body.innerText || '').slice(0, 800);
  return out;
});

log('===== DOM DUMP =====');
log('URL:', dump.url);
log('标题:', dump.title);
log('video:', dump.videos, '| iframe:', dump.iframes.length, dump.iframes);
log('OCS 全局变量:', dump.ocsGlobals);
log('OCS 节点:', dump.ocsNodes);
log('ShadowDOM 宿主:', dump.shadowHosts);
log('--- class 命中 TOP20 ---');
for (const [k, v] of dump.classHits) log(`  ${v}\t${k}`);
log('--- 带时间的疑似目录项 ---');
for (const it of dump.timeItems) log(`  <${it.tag} class="${it.cls}"> parent="${it.parentCls}" → ${it.text}`);
log('--- 正文前 800 字 ---');
log(dump.bodyText);

const shot = path.join(SHOT_DIR, 'lesson-page.png');
await page.screenshot({ path: shot });
log('截图:', shot);

// 各 frame 里查 video
for (const frame of page.frames()) {
  try {
    const v = await frame.evaluate(() => document.querySelectorAll('video').length);
    if (v) log(`frame 内 video: ${frame.url().slice(0, 90)} (${v} 个)`);
  } catch { /* 跨域读不到 */ }
}

log('READY 浏览器保持打开中；把上面 DUMP 发我，或直接让我继续操作。');

// 挂住，保持浏览器存活
await new Promise(() => {});
