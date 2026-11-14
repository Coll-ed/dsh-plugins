/**
 * 倍速能力探测：智慧树到底允许几倍速、服务端认不认
 *
 * 做法：
 *   1. 用已登录的自动化 profile 打开课程页
 *   2. 读出播放器倍速菜单的可用档位（.speedList [rate]）
 *   3. 直接把 video.playbackRate 设到指定值，看是否被播放器/脚本重置
 *   4. 监听学习进度上报请求，记录 currentTime 增速 → 判断服务端按什么记账
 *
 * 运行：node probe_speed.mjs --url "<课程页>" [--rate 3]
 */

import { chromium } from 'playwright';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { STEALTH_INIT } from './lesson_driver.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(SCRIPT_DIR, '_edge_profile');

const SETTLE_MS = 6000;
// 观察窗口：观察这么久内的进度上报（毫秒）
const WATCH_MS = 25000;
// 设完倍速后等多久再读回，判断有没有被重置（毫秒）
const RESET_CHECK_MS = 4000;

const argVal = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const targetUrl = argVal('url');
const tryRate = Number(argVal('rate', '3'));
if (!targetUrl) { console.error('缺少 --url'); process.exit(1); }

const log = (...a) => console.log('[probe]', ...a);

const context = await chromium.launchPersistentContext(PROFILE_DIR, {
  channel: 'msedge',
  headless: false,
  viewport: null,
  ignoreDefaultArgs: ['--no-sandbox'],
  args: ['--start-maximized', '--autoplay-policy=no-user-gesture-required'],
});
await context.addInitScript(STEALTH_INIT);
const page = context.pages()[0] ?? await context.newPage();

// 记录所有与学习进度相关的请求，便于判断记账口径
const netLog = [];
page.on('request', (req) => {
  const u = req.url();
  if (!/zhihuishu|polymas/.test(u)) return;
  if (!/progress|learn|study|save|log|heartbeat|record|report|ev/i.test(u)) return;
  netLog.push({ t: Date.now(), kind: 'req', url: u.slice(0, 120), body: (req.postData() || '').slice(0, 200) });
});
page.on('response', async (res) => {
  const u = res.url();
  if (!/progress|learn|study|save|log|heartbeat|record|report|ev/i.test(u)) return;
  try {
    const text = await res.text();
    netLog.push({ t: Date.now(), kind: 'res', url: u.slice(0, 100), body: text.slice(0, 200) });
  } catch { /* 读不到就跳过 */ }
});

await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForTimeout(SETTLE_MS);
log('当前 URL:', page.url());

if (/login\./i.test(page.url())) {
  log('掉登录态了，需要重新登录。请手动登录后重跑。');
  await new Promise(() => {});
}

// ---- 1. 播放器倍速菜单档位 ----
const speedInfo = await page.evaluate(() => {
  const nodes = [...document.querySelectorAll('.speedList [rate], [class*=speed] [rate], .vjs-menu-item')];
  const rates = nodes.map((n) => n.getAttribute('rate') || (n.textContent || '').trim()).filter(Boolean);
  const v = document.querySelector('video');
  return {
    menuRates: [...new Set(rates)],
    currentRate: v ? v.playbackRate : null,
    paused: v ? v.paused : null,
    duration: v ? v.duration : null,
  };
});
log('播放器倍速档位:', speedInfo.menuRates);
log('当前 playbackRate:', speedInfo.currentRate, '| 暂停:', speedInfo.paused, '| 时长:', speedInfo.duration);

// ---- 2. 直接设倍速，看会不会被重置 ----
await page.evaluate(() => {
  const v = document.querySelector('video');
  if (v) { v.muted = true; v.play().catch(() => {}); }
});

await page.waitForTimeout(1500);

const setResult = await page.evaluate((rate) => {
  const v = document.querySelector('video');
  if (!v) return { ok: false, reason: 'no video' };
  try {
    v.playbackRate = rate;
    return { ok: true, readback: v.playbackRate };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}, tryRate);
log(`尝试设 ${tryRate}x →`, JSON.stringify(setResult));

await page.waitForTimeout(RESET_CHECK_MS);
const afterSet = await page.evaluate(() => {
  const v = document.querySelector('video');
  return v ? { rate: v.playbackRate, t: v.currentTime, paused: v.paused } : null;
});
log('4 秒后读回:', JSON.stringify(afterSet));

// ---- 3. 观察窗口内的进度增长与网络上报 ----
const t0 = await page.evaluate(() => {
  const v = document.querySelector('video');
  return v ? v.currentTime : 0;
});
const t0At = Date.now();
await page.waitForTimeout(WATCH_MS);
const t1 = await page.evaluate(() => {
  const v = document.querySelector('video');
  return v ? { t: v.currentTime, rate: v.playbackRate, paused: v.paused } : null;
});
const realElapsed = (Date.now() - t0At) / 1000;
const mediaAdvanced = t1 ? t1.t - t0 : 0;

log('===== 观察窗口结果 =====');
log(`真实经过 ${realElapsed.toFixed(1)} 秒，视频内推进 ${mediaAdvanced.toFixed(1)} 秒`);
log(`实际倍率 ≈ ${(mediaAdvanced / realElapsed).toFixed(2)}x（设定值 ${tryRate}x）`);
log('结束状态:', JSON.stringify(t1));

log('===== 进度相关网络请求 =====');
if (!netLog.length) log('（窗口内没有捕获到进度上报，可能是心跳间隔更长）');
for (const n of netLog.slice(-15)) {
  log(`[${n.kind}] ${n.url}`);
  if (n.body) log(`      ${n.body}`);
}

log('DONE 浏览器保持打开');
await new Promise(() => {});
