/**
 * @dsh-external/dsh-inline-media —— client 半。
 *
 * 思路取自 media-preview（xiaokaizhou）的成熟实现，关键三点：
 *  1. **替换匹配处**（replace in place），不是 insertBefore 追加 ——
 *     追加的节点不在 React 虚拟 DOM 里，一次重渲染就被清掉；
 *     替换的是文本节点本身，React 重建时会再触发一次 observer，最终收敛。
 *  2. **WeakSet 记录已处理的文本节点**，避免 mutation 风暴里反复重写。
 *  3. **绝不碰编辑区**（composer / input / textarea / contenteditable / role=textbox），
 *     否则用户打字时会被抢走输入。
 *
 * 与 media-preview 的差异：
 *  - 只处理显式引用 [[play:绝对路径]]，不做裸路径自动替换（避免误伤普通文字）。
 *  - 路径正则支持 Windows 盘符（media-preview 只认 /Users /tmp 等 Unix 根）。
 */
window.__ModuleLoader__.load({
  id: '@dsh-external/dsh-inline-media',
  factory: function () {
    var module = { exports: {} };
    var exports = module.exports;

    var name = '@dsh-external/dsh-inline-media';
    var inject = [];

    var PLAY_RE = /\[\[\s*play\s*:\s*([^\]\n]+?)\s*\]\]/gi;
    // 终止符要带 & —— 图片代理常见形态 ?url=xxx.jpg&thumbnail=...
    var VIDEO_RE = /\.(?:mp4|webm|mov|m4v|mkv|ogv|avi|3gp)(?:[?#&]|$)/i;
    var AUDIO_RE = /\.(?:mp3|m4a|wav|flac|ogg|opus|aac)(?:[?#&]|$)/i;
    var IMG_RE = /\.(?:jpe?g|png|gif|webp|avif|bmp|svg)(?:[?#&]|$)/i;

    var processed = new WeakSet();
    var MOUNT = 'data-im-mount';

    /** 编辑区防护：这些容器里的文字一律不动。 */
    function inEditable(node) {
      var el = node.parentElement;
      if (!el) return true;
      return !!el.closest(
        'input, textarea, [contenteditable=""], [contenteditable="true"], ' +
        '[role="textbox"], [role="searchbox"], [role="combobox"], pre, code', 
      );
    }

    /** 网络直链 vs 本地路径：前者走 ?src=（host 302），后者走 ?path=（host 流式 Range） */
    function isRemote(ref) {
      return /^https?:\/\//i.test(ref);
    }

    /**
     * Markdown 图片的本地路径识别。
     *
     * 起因：模型会写 `![](C:\Users\...\xx.png)`，Markdown 渲染成 `<img src="C:\...">`，
     * 浏览器读不了本地路径 → 必「加载失败」。这里把它认出来，交给 makePlayer。
     * 也认 `file:///C:/...`、正斜杠写法、以及 **无后缀的 .dsh 附件对象路径**
     * （`...\.dsh\attachments\v1\objects\f0\f049...`，host 半按魔数嗅探类型）。
     */
    function localPathOf(src) {
      if (!src) return null;
      var s = String(src).trim();
      if (!s) return null;
      if (/^(https?:|data:|blob:)/i.test(s)) return null;   // 远程/内联，浏览器自己能读
      if (s.charAt(0) === '/') return null;                 // 站内路由，含 /inline-media
      if (/%[0-9a-f]{2}/i.test(s)) {
        try { s = decodeURIComponent(s); } catch (e) { /* 保留原样再试 */ }
      }
      if (/^file:\/\//i.test(s)) {
        var p = s.replace(/^file:\/\//i, '');
        if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
        return p.replace(/\//g, '\\');
      }
      if (/^[a-zA-Z]:[\\/]/.test(s)) return s.replace(/\//g, '\\');
      if (/^\\\\[^\\]/.test(s)) return s;                   // UNC
      return null;
    }

    /** 就地替换 Markdown 图片节点（React 重渲染时会再触发一次，收敛即可）。 */
    function rewriteImage(img) {
      if (!img || img.tagName !== 'IMG' || processed.has(img)) return;
      if (img.hasAttribute('data-im-media')) return;        // 已经是我们的播放器
      if (img.closest && img.closest('[data-im-mount]')) return;
      var path = localPathOf(img.getAttribute('src'));
      if (!path) return;
      if (inEditable(img)) return;
      var wrap = makePlayer(path);
      var alt = img.getAttribute('alt');
      if (alt) wrap.setAttribute('title', alt);
      var parent = img.parentNode;
      if (!parent) return;
      try {
        parent.replaceChild(wrap, img);
        processed.add(img);
      } catch (e) { /* 节点已被移除等情况，忽略 */ }
    }

    function urlFor(ref) {
      return isRemote(ref)
        ? '/inline-media?src=' + encodeURIComponent(ref)
        : '/inline-media?path=' + encodeURIComponent(ref);
    }

    /** HLS 播放列表（.m3u8）——<video> 在 Chrome/Edge 里播不了，必须过 hls.js */
    function isHls(ref) {
      return /\.m3u8(\?|#|$)/i.test(ref) || /[?&](format|type)=hls\b/i.test(ref);
    }

    /** 走 host 代理：重写 m3u8 + 带 Referer，否则 hls.js 会被 CORS / 403 拦住 */
    function hlsSrc(ref) {
      return '/inline-media?hls=' + encodeURIComponent(ref);
    }

    /** 按需加载本地 hls.js（一次；不依赖 CDN） */
    function loadHls() {
      if (window.Hls) return Promise.resolve(window.Hls);
      if (loadHls.pending) return loadHls.pending;
      loadHls.pending = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = '/inline-media?asset=hls';
        s.onload = function () { resolve(window.Hls); };
        s.onerror = function () { reject(new Error('hls.js load failed')); };
        document.head.appendChild(s);
      });
      return loadHls.pending;
    }

    /** 用 hls.js 接管 video；不支持时退回原生 src（Safari 原生 HLS） */
    function attachHls(el, src) {
      loadHls().then(function (Hls) {
        if (!Hls || !Hls.isSupported()) { el.src = src; return; }
        var hls = new Hls({ enableWorker: true, lowLatencyMode: false });
        hls.on(Hls.Events.ERROR, function (_evt, data) {
          if (data && data.fatal) {
            try { hls.destroy(); } catch (e) { /* ignore */ }
            // 交给下面统一的 error 监听显示提示
            el.dispatchEvent(new Event('error'));
          }
        });
        hls.loadSource(src);
        hls.attachMedia(el);
        el.__hls = hls;
      }).catch(function () { el.src = src; });
    }

    // 播放器海报（内联 SVG，不依赖网络）：替换发生的瞬间就有画面，
    // 流的加载由它承接 —— 用户不会先看到一个黑框。
    var POSTER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 293">' +
      '<rect width="520" height="293" fill="#0b0b0f"/>' +
      '<circle cx="260" cy="132" r="30" fill="none" stroke="#3f4654" stroke-width="3"/>' +
      '<path d="M250 118l26 14-26 14z" fill="#5b6473"/>' +
      '<text x="260" y="200" text-anchor="middle" fill="#5b6473" ' +
      'font-family="system-ui,-apple-system,sans-serif" font-size="13">加载中…</text>' +
      '</svg>'
    );

    function makePlayer(ref) {
      var wrap = document.createElement('span');
      wrap.setAttribute(MOUNT, ref);
      wrap.style.cssText = 'display:block;margin:8px 0;max-width:520px;box-sizing:border-box';

      // 无后缀的远程地址（bing 图片代理、CDN 直链常见形态）：先按图片试，
      // 失败再换 <video> 重试一次 —— 光看 URL 认不出类型，只能让浏览器试。
      var remote = isRemote(ref);
      var hasExt = VIDEO_RE.test(ref) || AUDIO_RE.test(ref) || IMG_RE.test(ref);
      var ambiguous = remote && !hasExt;

      var kind = VIDEO_RE.test(ref) ? 'video'
        : AUDIO_RE.test(ref) ? 'audio'
        : IMG_RE.test(ref) ? 'img'
        : 'img'; // 远程无后缀按图片；本地无后缀也按图片

      function buildEl(k) {
        var node
        if (k === 'video') {
          node = document.createElement('video')
          node.controls = true
          // auto 而非 metadata：向后 seek 需要已缓冲的片段，metadata 只取头部会导致后退失败
          node.preload = 'auto'
          node.setAttribute('playsinline', '')
          node.setAttribute('poster', POSTER)
          // 不写死 type：网络直链可能是 webm/m3u8，交给浏览器嗅探
          node.style.cssText = 'width:100%;aspect-ratio:16/9;height:auto;border-radius:10px;background:#000;display:block'
        } else if (k === 'audio') {
          node = document.createElement('audio')
          node.controls = true
          node.preload = 'auto'
          node.style.cssText = 'width:100%;display:block'
        } else {
          node = document.createElement('img')
          node.style.cssText = 'max-width:100%;border-radius:10px;display:block'
        }
        node.setAttribute('data-im-media', '1')
        return node
      }

      function showTip(node) {
        var code = node.error && node.error.code
        var tip = document.createElement('span')
        tip.style.cssText = 'display:block;margin-top:6px;font-size:12px;color:#f87171;font-family:ui-monospace,monospace'
        tip.textContent = '加载失败 code=' + (code === undefined ? 'unknown' : code) + ' :: ' + ref
        wrap.appendChild(tip)
      }

      function wire(node) {
        node.addEventListener('error', function () {
          // 类型不明的远程地址：img 失败换 video，video 失败换回 img，各试一次
          var alt = node.tagName === 'IMG' ? 'video' : node.tagName === 'VIDEO' ? 'img' : null
          if (ambiguous && alt && !node.__tried) {
            var next = buildEl(alt)
            next.__tried = true
            wire(next)
            if (isHls(ref)) attachHls(next, hlsSrc(ref))
            else next.src = urlFor(ref)
            if (node.parentNode === wrap) wrap.replaceChild(next, node)
            return
          }
          showTip(node)
        })
      }

      var el = buildEl(kind)
      wire(el)
      if (isHls(ref)) attachHls(el, hlsSrc(ref));
      else el.src = urlFor(ref);
      wrap.appendChild(el);
      return wrap;
    }

    /** 就地替换一个文本节点里的所有 [[play:...]] 标记。 */
    function rewrite(node) {
      if (!node || node.nodeType !== 3) return;
      if (processed.has(node)) return;
      var text = node.nodeValue || '';
      if (text.indexOf('[[play') < 0 && text.indexOf('[[ play') < 0) return;
      if (inEditable(node)) return;

      var parent = node.parentNode;
      if (!parent) return;

      PLAY_RE.lastIndex = 0;
      var matches = [];
      var m;
      while ((m = PLAY_RE.exec(text)) !== null) {
        matches.push({ raw: m[0], path: (m[1] || '').trim(), index: m.index });
      }
      if (matches.length === 0) return;

      var frag = document.createDocumentFragment();
      var cursor = 0;
      for (var i = 0; i < matches.length; i += 1) {
        var hit = matches[i];
        if (hit.index > cursor) {
          frag.appendChild(document.createTextNode(text.slice(cursor, hit.index)));
        }
        if (hit.path) frag.appendChild(makePlayer(hit.path));
        cursor = hit.index + hit.raw.length;
      }
      if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));

      try {
        parent.replaceChild(frag, node);
        // 只有替换成功才标记，否则下次可以重试（早先放在前面会导致失败后永久跳过）
        processed.add(node);
      } catch (e) { /* 节点已被移除等情况，忽略 */ }
    }

    /**
     * Markdown 会把裸 URL 自动变成 <a>，于是 [[play:https://...]] 在 DOM 里被拆成三段：
     *   文本「[[play:」 + <a>url</a> + 文本「]]」
     * PLAY_RE 在单个文本节点里永远匹配不到，标记就原样显示成文字。
     * 这里把这三段识别出来，合并后走与本地路径完全相同的 makePlayer 路径。
     */
    function rewriteAnchor(a) {
      if (!a || a.nodeType !== 1 || a.tagName !== 'A') return;
      if (processed.has(a)) return;
      var prev = a.previousSibling;
      var next = a.nextSibling;
      if (!prev || prev.nodeType !== 3) return;
      if (!next || next.nodeType !== 3) return;
      var before = prev.nodeValue || '';
      var after = next.nodeValue || '';
      var mHead = /\[\[\s*play\s*:\s*$/.exec(before);
      if (!mHead) return;
      var mTail = /^\s*\]\]/.exec(after);
      if (!mTail) return;
      var href = a.getAttribute('href') || '';
      if (!href) return;

      var frag = document.createDocumentFragment();
      var head = before.slice(0, mHead.index);
      if (head) frag.appendChild(document.createTextNode(head));
      frag.appendChild(makePlayer(href));
      var tail = after.slice(mTail[0].length);
      if (tail) frag.appendChild(document.createTextNode(tail));

      var parent = a.parentNode;
      if (!parent) return;
      try {
        parent.insertBefore(frag, prev);
        parent.removeChild(prev);
        parent.removeChild(a);
        parent.removeChild(next);
        processed.add(a);
      } catch (e) { /* 节点已被移除等情况，忽略 */ }
    }

    /** 遍历子树里的文本节点。 */
    function walk(root) {
      if (!root) return;
      if (root.nodeType === 3) {
        rewrite(root);
        return;
      }
      if (root.nodeType !== 1) return;
      if (root.hasAttribute && root.hasAttribute(MOUNT)) return;
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) rewrite(node);

      // 被 Markdown 拆散成 <a> 的标记单独处理一遍
      if (root.querySelectorAll) {
        var anchors = root.querySelectorAll('a[href]');
        for (var i = 0; i < anchors.length; i += 1) {
          try { rewriteAnchor(anchors[i]); } catch (e) { /* ignore */ }
        }
        // Markdown 图片：`![](C:\本地路径)` 渲染出的 <img> 交给内联播放器
        var imgs = root.querySelectorAll('img[src]');
        for (var j = 0; j < imgs.length; j += 1) {
          try { rewriteImage(imgs[j]); } catch (e) { /* ignore */ }
        }
      }
    }

    function apply() {
      if (typeof document === 'undefined' || !document.body) return;

      if (window.__dshInlineMediaOn) return;
      window.__dshInlineMediaOn = true;

      // ★ 稳定检测：每次 DOM 变更都重置计时器，只有整页静默这么久才动手替换。
      //   这是 replaceChild 不炸 React 的前提 —— 替换必须发生在 React 停止更新之后。
      //   800ms 太拖沓；流式输出时 chunk 间隔通常 30~120ms，350ms 静默已足够判断"停下来了"。
      var IDLE_MS = 200;
      var timer = null;
      function schedule(root) {
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          timer = null;
          try { walk(document.body); } catch (e) { /* ignore */ }
        }, IDLE_MS);
      }

      // ★ 观察回调里**只重置计时器**，绝不立即替换。
      //   流式输出时每个 chunk 都会触发这里；立即替换必然打崩 React。
      var observer = new MutationObserver(function () { schedule(); });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });

      schedule();
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = name;
    exports.testing = Object.freeze({ PLAY_RE, walk, rewrite });
    return module.exports;
  },
});
