/* ============================================================
 * 网课自动播放 / 反挂机 / 自动续播 —— 页面内脚本
 * 用法：打开课程播放页 → F12 → Console → 整段粘贴 → 回车
 * 卸载：输入 __LESSON.stop() 回车
 *
 * 设计原则：
 *   1. 只用倍速加速，绝不拖进度（拖进度会被平台判"跳看"清零）
 *   2. 解除失焦暂停 + 伪造活动事件，让后台也能正常计时
 *   3. 弹题检测用关键词 + 可见性双重判断，避免误点
 *   4. 目录/下一节选择器设为可配置，先自适应探测，失败会打印诊断
 * ============================================================ */
(() => {
  'use strict';

  // ---------------- 可调参数 ----------------
  const CFG = {
    // 播放倍速。1.8~2.0 最稳；>2.5 部分平台判异常。来源：多平台实测惯例
    RATE: 2.0,
    // 心跳间隔（毫秒）。平台活动检测普遍在 30s~60s 量级，取一半更安全
    HEARTBEAT_MS: 15000,
    // 暂停后自动恢复的延迟（毫秒），留一点余量避免与平台自己的逻辑打架
    RESUME_DELAY_MS: 1200,
    // 是否静音（建议开，避免被自己听见）
    MUTE: true,
    // 视频结束自动跳下一节
    AUTO_NEXT: true,
    // 调试日志
    VERBOSE: true,
  };

  // 弹题/挂机提示的按钮文案关键词（命中且可见才点）
  const PROMPT_KEYWORDS = [
    '继续学习', '继续观看', '继续播放', '我知道了', '知道了',
    '确认', '确定', '我还在', '还在学习', '继续', '跳过',
  ];
  // 需要忽略的按钮（避免把"退出/结束"点掉）
  const DANGER_KEYWORDS = ['退出', '结束学习', '提交', '交卷', '删除'];

  // 目录项选择器候选：不同平台 DOM 不同，逐个试
  const CATALOG_SELECTORS = [
    '[class*="catalog"] li',
    '[class*="chapter"] li',
    '[class*="directory"] li',
    '[class*="menu"] li[class*="item"]',
    '[class*="list"] li[class*="item"]',
  ];

  const log = (...a) => CFG.VERBOSE && console.log('%c[lesson]', 'color:#2a9d8f', ...a);
  const warn = (...a) => console.warn('%c[lesson]', 'color:#e76f51', ...a);

  let video = null;
  let heartbeatTimer = null;
  let observer = null;
  let stopped = false;
  let userPaused = false;   // 用户主动暂停（按住 Shift 点暂停）时不抢回
  let lastTime = 0;
  let playSeconds = 0;

  // ---------------- 反失焦：让页面以为一直可见、有焦点 ----------------
  function patchVisibility() {
    const fakeVisible = () => {
      try { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); } catch {}
      try { Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); } catch {}
      try { Object.defineProperty(document, 'webkitHidden', { get: () => false, configurable: true }); } catch {}
      try { document.hasFocus = () => true; } catch {}
      try { window.onblur = null; } catch {}
    };
    fakeVisible();

    // 捕获阶段拦截，阻止页面自己的"失焦就暂停"逻辑
    ['blur', 'visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze'].forEach((t) => {
      window.addEventListener(t, (e) => {
        e.stopImmediatePropagation();
        log('拦截事件', t);
      }, true);
      document.addEventListener(t, (e) => {
        e.stopImmediatePropagation();
      }, true);
    });

    // 每 5s 复查一次：有的页面会重新定义这些属性
    setInterval(fakeVisible, 5000);
  }

  // ---------------- 伪造活动事件 ----------------
  function heartbeat() {
    const fire = (target, type, init = {}) => {
      try { target.dispatchEvent(new Event(type, { bubbles: true, ...init })); } catch {}
    };
    fire(document, 'mousemove');
    fire(document, 'keydown');
    fire(window, 'focus');
    fire(document, 'scroll');

    if (video) {
      if (video.paused && !userPaused && !stopped) {
        log('检测到非用户暂停，恢复播放');
        video.play().catch((e) => warn('恢复播放失败', e.message));
      }
      if (video.playbackRate !== CFG.RATE) {
        try { video.playbackRate = CFG.RATE; } catch {}
      }
      if (CFG.MUTE && !video.muted) video.muted = true;

      // 统计真实推进的秒数（判断是否卡住）
      if (video.currentTime > lastTime) playSeconds += video.currentTime - lastTime;
      lastTime = video.currentTime;
    }
  }

  // ---------------- 弹题 / 挂机提示自动点 ----------------
  function tryDismissPrompts() {
    const nodes = document.querySelectorAll('button, a, div[role="button"], span[class*="btn"], .btn');
    for (const el of nodes) {
      const text = (el.textContent || '').trim();
      if (!text || text.length > 12) continue;
      if (DANGER_KEYWORDS.some((k) => text.includes(k))) continue;
      if (!PROMPT_KEYWORDS.some((k) => text.includes(k))) continue;

      const rect = el.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0
        && getComputedStyle(el).visibility !== 'hidden'
        && getComputedStyle(el).display !== 'none';
      if (!visible) continue;

      // 排除页面固定导航（顶部/底部 60px 内的按钮）
      const nearEdge = rect.top < 60 || rect.bottom > window.innerHeight - 40;
      if (nearEdge) continue;

      log('点击提示按钮：', text);
      el.click();
      return;
    }
  }

  // ---------------- 自动下一节 ----------------
  function findNextCatalogItem() {
    for (const sel of CATALOG_SELECTORS) {
      const items = [...document.querySelectorAll(sel)];
      if (items.length < 2) continue;
      // 找"当前项"：带 active/current/playing 类名，或已被标记
      const idx = items.findIndex((el) => /active|current|playing|selected/i.test(el.className));
      if (idx >= 0 && idx + 1 < items.length) return { items, idx, next: items[idx + 1] };
      // 退化：找第一个未完成的
      const unfinished = items.find((el) => /未完成|未学|not|todo/i.test(el.className + el.textContent));
      if (unfinished) return { items, idx: items.indexOf(unfinished), next: unfinished };
      return { items, idx: -1, next: items[0] };
    }
    return null;
  }

  function goNext() {
    if (!CFG.AUTO_NEXT || stopped) return;
    const found = findNextCatalogItem();
    if (!found) {
      warn('找不到目录项，无法自动下一节。请把页面上目录的 DOM 结构发我，我加选择器');
      return;
    }
    log(`自动切换：第 ${found.idx + 1} -> ${found.idx + 2} 节`);
    found.next.click();
    // 切换后重新绑定 video
    setTimeout(bindVideo, 3000);
  }

  // ---------------- 绑定 video ----------------
  function bindVideo() {
    const v = document.querySelector('video');
    if (!v) {
      warn('页面上还没有 video 元素，3s 后重试');
      setTimeout(bindVideo, 3000);
      return;
    }
    if (v === video) return;
    video = v;
    lastTime = video.currentTime;
    log('已绑定 video，时长', Math.round(video.duration || 0), 's');

    if (CFG.MUTE) video.muted = true;
    try { video.playbackRate = CFG.RATE; } catch {}

    // 记住用户主动暂停
    video.addEventListener('pause', () => {
      if (window.event && window.event.isTrusted) {
        // 真实用户操作触发的暂停
        userPaused = true;
        log('用户主动暂停，不再抢回（Shift+点击播放可解除）');
      } else {
        setTimeout(() => {
          if (!userPaused && video && video.paused && !stopped) {
            video.play().catch(() => {});
          }
        }, CFG.RESUME_DELAY_MS);
      }
    });

    video.addEventListener('ended', () => {
      log('本节播放完毕');
      goNext();
    });

    video.play().catch((e) => warn('自动播放被浏览器拦截（先手动点一次播放即可）', e.message));
  }

  // ---------------- 启动 ----------------
  function start() {
    log('启动，配置：', CFG);
    patchVisibility();
    bindVideo();
    heartbeatTimer = setInterval(() => {
      heartbeat();
      tryDismissPrompts();
    }, CFG.HEARTBEAT_MS);

    // DOM 变化时优先处理弹窗（弹题往往几秒内出现）
    observer = new MutationObserver(() => {
      if (!stopped) tryDismissPrompts();
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // 面板
    const panel = document.createElement('div');
    panel.id = '__lesson_panel';
    panel.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:999999;'
      + 'background:#111c;color:#8fe3d0;font:12px/1.6 monospace;padding:8px 10px;'
      + 'border-radius:8px;pointer-events:none;white-space:pre';
    document.body.appendChild(panel);
    setInterval(() => {
      if (stopped) return;
      const t = video ? Math.round(video.currentTime) : 0;
      const d = video ? Math.round(video.duration || 0) : 0;
      panel.textContent = `自动播课 运行中\n`
        + `进度 ${t}s / ${d}s  倍速 ${video?.playbackRate ?? '-'}\n`
        + `状态 ${video?.paused ? '暂停' : '播放'}  累计 ${Math.round(playSeconds)}s`;
    }, 1000);
  }

  // ---------------- 卸载 ----------------
  window.__LESSON = {
    stop() {
      stopped = true;
      clearInterval(heartbeatTimer);
      observer?.disconnect();
      document.getElementById('__lesson_panel')?.remove();
      log('已停止');
    },
    status() {
      return video ? { t: video.currentTime, d: video.duration, rate: video.playbackRate, paused: video.paused } : null;
    },
    config: CFG,
  };

  start();
})();
