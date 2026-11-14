/**
 * 页面勘察 + 截图
 * 用途：打开指定课程页，截图并 dump 关键结构（iframe / video / 目录候选选择器）
 * 运行：node shot_page.mjs --url "<URL>" [--tag name]
 */

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { STEALTH_INIT } from './lesson_driver.mjs';

const EDGE_USER_DATA = path.join(
  process.env.LOCALAPPDATA ?? '',
  'Microsoft', 'Edge', 'User Data',
);
// 截图存放目录（相对脚本所在目录）
const SHOT_DIR = path.join(path.dirname(pathToFileURL(process.argv[1]).pathname.replace(/^\//, '')), 'shots');
// 页面加载后额外等待时间（毫秒）：给异步渲染/登录跳转留时间
const SETTLE_MS = 8000;

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const url = arg('url');
if (!url) { console.error('缺少 --url'); process.exit(1); }
const tag = arg('tag', 'page');
// --tmp：使用一次性临时 profile（不碰你正在用的 Edge，但也没有登录态）
const useTmp = process.argv.includes('--tmp');

await fs.mkdir(SHOT_DIR, { recursive: true });

const os = await import('node:os');
const profileDir = useTmp
  ? await fs.mkdtemp(path.join(os.tmpdir(), 'edge-probe-'))
  : EDGE_USER_DATA;
console.log('[shot] profile:', profileDir, useTmp ? '(临时)' : '(你的 Edge)');
let context;
try {
  context = await chromium.launchPersistentContext(profileDir, {
    channel: 'msedge',
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--autoplay-policy=no-user-gesture-required'],
  });
} catch (e) {
  console.error('[shot] 启动失败:', e.message);
  console.error('[shot] 如果是 profile 被锁，请先完全退出 Edge，或加 --tmp 用临时 profile');
  process.exit(1);
}

await context.addInitScript(STEALTH_INIT);
const page = context.pages()[0] ?? await context.newPage();
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForTimeout(SETTLE_MS);

const info = await page.evaluate(() => {
  const sel = [
    '[class*="catalog"] li', '[class*="chapter"] li', '[class*="directory"] li',
    '[class*="menu"] li[class*="item"]', '[class*="list"] li[class*="item"]',
    '.clearfix.video', '.catalogue_li', '.chapter_item', '.video_list li',
  ];
  const counts = {};
  for (const s of sel) counts[s] = document.querySelectorAll(s).length;
  return {
    title: document.title,
    href: location.href,
    videos: document.querySelectorAll('video').length,
    iframes: [...document.querySelectorAll('iframe')].map((f) => f.src || '(no src)'),
    counts,
    bodyText: (document.body.innerText || '').slice(0, 500),
  };
});

const shotPath = path.join(SHOT_DIR, `${tag}.png`);
await page.screenshot({ path: shotPath, fullPage: false });

console.log('[shot] 页面标题:', info.title);
console.log('[shot] 当前 URL:', info.href);
console.log('[shot] 顶层 video 数:', info.videos);
console.log('[shot] iframe:', info.iframes.length ? info.iframes : '无');
console.log('[shot] 目录候选命中:', JSON.stringify(info.counts));
console.log('[shot] 正文前 500 字:\n' + info.bodyText);
console.log('[shot] 截图已存:', shotPath);

// 所有 frame 里再查一次 video（视频常在 iframe 内）
for (const frame of page.frames()) {
  try {
    const v = await frame.evaluate(() => document.querySelectorAll('video').length);
    if (v > 0) console.log(`[shot] frame 内有 video: ${frame.url()} (${v} 个)`);
  } catch { /* 跨域 frame 读不到，忽略 */ }
}

await page.waitForTimeout(1500);
await context.close();
