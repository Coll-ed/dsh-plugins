/**
 * 反自动化指纹自检 —— 验证"模拟"是否真的成立
 *
 * 检测 9 项平台最常查的自动化痕迹，并实测一次真实鼠标点击的 isTrusted。
 * 运行：node probe_stealth.mjs
 * 说明：使用独立的临时 profile，不会动你正在用的 Edge。
 */

import { chromium } from 'playwright';
import { STEALTH_INIT } from './lesson_driver.mjs';

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  const mark = pass ? 'PASS' : 'FAIL';
  console.log(`[${mark}] ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({
  channel: 'msedge',
  headless: false,
  args: ['--autoplay-policy=no-user-gesture-required'],
});

const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await context.addInitScript(STEALTH_INIT);

const page = await context.newPage();
await page.goto('data:text/html,<h1>stealth probe</h1>');
await page.waitForTimeout(500);

// 1) navigator.webdriver —— 检测脚本第一眼看的就是这个
const webdriver = await page.evaluate(() => navigator.webdriver);
record('navigator.webdriver 不暴露', webdriver === undefined || webdriver === false, String(webdriver));

// 2) window.chrome —— 真实 Edge/Chrome 必有
const hasChromeObj = await page.evaluate(() => typeof window.chrome === 'object' && window.chrome !== null);
record('window.chrome 存在', hasChromeObj);

// 3) plugins 数量 —— 自动化环境常为 0
const pluginCount = await page.evaluate(() => navigator.plugins.length);
record('navigator.plugins 数量 > 0', pluginCount > 0, `${pluginCount} 个`);

// 4) languages 与中文环境一致
const langs = await page.evaluate(() => navigator.languages.join(','));
record('navigator.languages 含 zh-CN', langs.includes('zh-CN'), langs);

// 5) Function.prototype.toString 伪装
const toStringLooksNative = await page.evaluate(() => {
  const desc = Object.getOwnPropertyDescriptor(navigator, 'webdriver');
  if (!desc || !desc.get) return 'no-getter';
  return Function.prototype.toString.call(desc.get).includes('[native code]');
});
record('被 hook 的函数 toString 显示 native', toStringLooksNative === true, String(toStringLooksNative));

// 6) UA 不含 Headless
const ua = await page.evaluate(() => navigator.userAgent);
record('UA 无 Headless 标记', !/Headless/i.test(ua));

// 7) 硬件信息不是极端值
const hw = await page.evaluate(() => navigator.hardwareConcurrency);
record('hardwareConcurrency 合理', hw >= 2 && hw <= 64, String(hw));

// 8) 通知权限查询不露馅
const permState = await page.evaluate(async () => {
  try {
    const p = await navigator.permissions.query({ name: 'notifications' });
    return p.state;
  } catch (e) { return 'error:' + e.message; }
});
record('permissions.query 可正常返回', !String(permState).startsWith('error'), String(permState));

// 9) 关键项：真实鼠标点击的 isTrusted
await page.evaluate(() => {
  window.__trust = null;
  document.addEventListener('mousedown', (e) => { window.__trust = e.isTrusted; }, { once: true, capture: true });
});
await page.mouse.move(300, 300);
await page.mouse.down();
await page.mouse.up();
await page.waitForTimeout(200);
const trusted = await page.evaluate(() => window.__trust);
record('真实鼠标事件 isTrusted = true', trusted === true, String(trusted));

// 附加：模拟一次键盘
await page.evaluate(() => {
  window.__keyTrust = null;
  document.addEventListener('keydown', (e) => { window.__keyTrust = e.isTrusted; }, { once: true, capture: true });
});
await page.keyboard.press('Shift');
await page.waitForTimeout(200);
const keyTrusted = await page.evaluate(() => window.__keyTrust);
record('真实键盘事件 isTrusted = true', keyTrusted === true, String(keyTrusted));

await page.waitForTimeout(800);
await browser.close();

const failed = results.filter((r) => !r.pass);
console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log('未通过项：');
  for (const f of failed) console.log('  -', f.name, f.detail ? `(${f.detail})` : '');
  process.exitCode = 1;
}
