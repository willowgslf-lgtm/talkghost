/**
 * update.js — 版本检查与安装包下载（App 内更新推送）。
 *
 * 真源：`GET /api/app/version`（代理读 update/version.json，或 TG_UPDATE_URL 远端）。
 * 本机版本从 index.html 的两个 meta 读，单一来源：
 *   <meta name="tg-app-version" content="2.0.0">
 *   <meta name="tg-app-version-code" content="2">
 *
 * 下载：走 `/api/app/save-apk`（fetch + getReader 流式读取），原生层边下载边写盘，
 * JS 逐块读取只累加字节数、读完即弃，不保留任何 chunk，内存不随下载增长。
 * 安装：走 `/api/app/install`，原生层调起系统安装器。
 *
 * 对外：
 *   TG.update.check(manual)  → Promise<{ok, hasUpdate, meta}>
 *   TG.update.open()         → 打开更新面板
 *   TG.update.init()         → 启动静默检查 + PWA waiting 检测
 *
 * 状态：idle | checking | latest | available | downloading | failed | downloaded
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  const CHECK_DELAY = 5000;
  const CHECK_INTERVAL_LABEL = '已最新';

  const state = {
    phase: 'idle',
    meta: null,          // 远端版本信息
    progress: 0,
    error: '',
    cached: false,       // 原生返回的缓存命中标记
    waiting: false,      // PWA 有 waiting worker
    manual: false,
    hasTotal: false      // 下载总大小是否已知（Content-Length / meta.size）
  };

  /* ==========================================================================
   * 1. 本机版本
   * ========================================================================== */

  function metaContent(name, fallback) {
    const el = document.querySelector('meta[name="' + name + '"]');
    const value = el ? String(el.getAttribute('content') || '').trim() : '';
    return value || fallback;
  }

  function localVersion() {
    return metaContent('tg-app-version', '2.0.0');
  }

  function localCode() {
    const n = U.num(metaContent('tg-app-version-code', '0'));
    return n === null ? 0 : n;
  }

  /** 语义化比对：先比 versionCode，缺失时退回字符串数字段比较。 */
  function isNewer(remote) {
    const remoteCode = U.num(remote && remote.versionCode);
    if (remoteCode !== null && localCode() > 0) return remoteCode > localCode();
    const a = String((remote && remote.version) || '').split('.').map(function (p) {
      return U.num(p.replace(/\D/g, '')) || 0;
    });
    const b = localVersion().split('.').map(function (p) {
      return U.num(p.replace(/\D/g, '')) || 0;
    });
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x > y) return true;
      if (x < y) return false;
    }
    return false;
  }

  /* ==========================================================================
   * 2. 顶部细条
   * ========================================================================== */

  function bar() {
    let el = document.getElementById('updbar');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'updbar';
    el.className = 'tg-updbar';
    el.hidden = true;
    const notice = document.getElementById('notice');
    const anchor = notice && notice.parentNode ? notice.parentNode : document.getElementById('app');
    if (anchor) {
      if (notice && notice.nextSibling) anchor.insertBefore(el, notice.nextSibling);
      else anchor.appendChild(el);
    }
    return el;
  }

  function showBar(text) {
    const el = bar();
    if (!el) return;
    el.innerHTML = '<span class="tg-updbar__text">' + esc(text) + '</span>' +
      '<button class="tg-updbar__btn" type="button" data-action="update-open">查看</button>';
    el.hidden = false;
  }

  function hideBar() {
    const el = bar();
    if (el) el.hidden = true;
  }

  /** 只更新顶部细条文案，保留细条内的按钮（下载/重启等）。 */
  function setBarText(text) {
    const el = bar();
    if (!el || el.hidden) return;
    const span = el.querySelector('.tg-updbar__text');
    if (span) span.textContent = text;
  }

  /* ==========================================================================
   * 3. 面板
   * ========================================================================== */

  function sizeText(bytes) {
    const n = U.num(bytes);
    if (n === null || n <= 0) return '';
    return U.fmtSize(n);
  }

  function panelBody() {
    const m = state.meta || {};
    const list = Array.isArray(m.changelog) && m.changelog.length
      ? '<ul class="tg-upd__list">' + m.changelog.map(function (line) {
        return '<li>' + esc(String(line)) + '</li>';
      }).join('') + '</ul>'
      : '<div class="tg-upd__hint">开发者没有写更新说明。</div>';
    const rows = '<div class="tg-upd__meta">' +
      '<span>v' + esc(m.version || '') + '</span>' +
      (sizeText(m.size) ? '<span>' + esc(sizeText(m.size)) + '</span>' : '') +
      (m.releasedAt ? '<span>' + esc(String(m.releasedAt).slice(0, 10)) + '</span>' : '') +
      '</div>';

    let action = '';
    if (state.phase === 'downloaded') {
      action = '<button class="tg-btn tg-btn--primary tg-btn--block" type="button" data-action="update-install">' +
        icon('i-check') + '<span>安装</span></button>' +
        '<div class="tg-upd__hint">已下载完成，点击安装，在系统弹窗中确认。</div>';
    } else if (state.phase === 'downloading') {
      const pct = Math.round(state.progress);
      // 稳定 id：进度回调用 DOM 属性直改，不重建整个 sheet（否则滑入动画反复播放导致晃动）。
      action = '<div class="tg-upd__progress"><i id="tg-upd-bar" style="width:' +
        (state.hasTotal ? pct : 0) + '%"></i></div>' +
        '<div class="tg-upd__hint" id="tg-upd-hint-text">' +
        (state.hasTotal ? '正在下载 ' + pct + '%' : '正在下载…') + '</div>';
    } else if (state.phase === 'failed') {
      action = '<button class="tg-btn tg-btn--primary tg-btn--block" type="button" data-action="update-download">重新下载</button>' +
        '<button class="tg-btn tg-btn--block" type="button" data-action="update-retry-line">换线路重试</button>' +
        '<div class="tg-upd__hint is-warn">' + esc(state.error || '下载失败') + '</div>';
    } else if (!m.apkUrl) {
      action = '<button class="tg-btn tg-btn--block" type="button" disabled>安装包暂未上传</button>' +
        '<div class="tg-upd__hint">发布者还没把 app.apk 放进 update/ 目录。</div>';
    } else {
      action = '<button class="tg-btn tg-btn--primary tg-btn--block" type="button" data-action="update-download">立即更新</button>';
    }

    const close = m.force
      ? ''
      : '<button class="tg-btn tg-btn--ghost tg-btn--block" type="button" data-action="update-later">稍后</button>';

    return '<div class="tg-upd">' +
      '<div class="tg-upd__head">发现新版本</div>' +
      rows +
      list +
      action +
      close +
      '</div>';
  }

  function apkName() {
    const v = state.meta && state.meta.version ? state.meta.version : localVersion();
    return 'talkghost-' + v + '.apk';
  }

  /**
   * 只更新面板 body：外壳（含 .tg-sheet 与滑入动画节点）保持不动，
   * 状态切换时不会重播动画；首次打开时才创建完整外壳。
   */
  function renderPanel() {
    const el = ui.layer('sheet');
    if (!el) return;
    const existingBody = el.querySelector('.tg-sheet__body');
    if (existingBody) {
      existingBody.innerHTML = panelBody();
      return;
    }
    const closable = !(state.meta && state.meta.force);
    el.innerHTML = '<div class="tg-sheet" role="document">' +
      '<div class="tg-sheet__grab" aria-hidden="true"></div>' +
      '<div class="tg-sheet__head">' +
        '<span class="tg-sheet__title">应用更新</span>' +
        (closable
          ? '<button class="tg-iconbtn" type="button" aria-label="关闭" data-action="close" data-layer="sheet">' + icon('i-close') + '</button>'
          : '') +
      '</div>' +
      '<div class="tg-sheet__body">' + panelBody() + '</div>' +
      '</div>';
  }

  /** 下载进度直改 DOM，绝不触碰 innerHTML —— 避免 sheet 重建重播滑入动画。 */
  function updateProgressDom() {
    if (typeof document === 'undefined') return;
    const pct = Math.round(state.progress);
    const bar = document.getElementById('tg-upd-bar');
    if (bar) bar.style.width = (state.hasTotal ? pct : 0) + '%';
    const hint = document.getElementById('tg-upd-hint-text');
    if (hint) hint.textContent = state.hasTotal ? '正在下载 ' + pct + '%' : '正在下载…';
  }

  function openPanel() {
    if (!state.meta && state.phase === 'idle') {
      check(true);
      return;
    }
    renderPanel();
    ui.stack.push('sheet', { kind: 'update' });
  }

  /* ==========================================================================
   * 4. 检查
   * ========================================================================== */

  /**
   * 检查更新；发现新版本（versionCode 更高）时自动触发下载，直接更新，
   * 跳过 available 状态的等待；最新版本仍停留在 latest 状态。
   * @param {boolean} [manual] 手动触发时给 toast 反馈
   */
  function check(manual) {
    state.manual = !!manual;
    if (manual) TG.toast('正在检查更新…');
    return TG.api.get('/api/app/version').then(function (env) {
      if (!env.ok || !env.data) {
        state.phase = 'idle';
        if (manual) TG.toast('检查更新失败，请稍后再试', 'warn');
        return { ok: false, hasUpdate: false, meta: null };
      }
      const meta = env.data;
      state.meta = meta;
      const has = isNewer(meta);
      if (has) {
        // 发现新版本：有安装包时直接进入下载，无需额外确认步骤
        showBar('发现新版本 v' + (meta.version || '') + ' · 正在下载');
        TG.bus.emit('tg:update', { hasUpdate: true, meta: meta });
        if (manual) TG.toast('发现新版本 v' + (meta.version || '') + '，正在下载');
        if (meta.apkUrl) {
          state.phase = 'downloading';
          download();
        } else {
          // 安装包暂未上传：保留 available，面板提示等待发布
          state.phase = 'available';
          showBar('发现新版本 v' + (meta.version || '') + ' · 查看');
        }
      } else {
        state.phase = 'latest';
        hideBar();
        if (manual) TG.toast(CHECK_INTERVAL_LABEL + (localVersion() ? '（v' + localVersion() + '）' : ''));
      }
      return { ok: true, hasUpdate: has, meta: meta };
    });
  }

  /* ==========================================================================
   * 5. 下载
   * ========================================================================== */

  function download() {
    const meta = state.meta;
    if (!meta || !meta.apkUrl) {
      TG.toast('安装包暂未上传', 'warn');
      return;
    }
    state.phase = 'downloading';
    state.progress = 0;
    state.error = '';
    state.cached = false;
    state.hasTotal = false;
    renderPanel();

    // 原生落盘下载：请求 /api/app/save-apk，原生层边下载边写盘、边把流转发给客户端。
    // JS 用 getReader 逐块读取，只累加 chunk 的 byteLength 拿进度，
    // 读完即弃 —— 不保存任何 chunk、不累积 ArrayBuffer、不解码整块二进制，
    // JS 内存恒定，彻底消除旧方案把 195MB 响应整体缓冲/解码造成的 OOM。
    const url = '/api/app/save-apk';
    fetch(url, { credentials: 'same-origin' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);

      const ctype = String(res.headers.get('Content-Type') || '').toLowerCase();

      // 缓存命中：原生返回小 JSON {ok, name, size, cached:true}，只读取小文本
      if (ctype.indexOf('application/json') >= 0) {
        return res.text().then(function (text) {
          try {
            const data = JSON.parse(text);
            if (data && data.ok && data.cached) state.cached = true;
          } catch (e) {
            // 缓存响应异常：按普通下载完成处理（原生已落盘）
          }
        });
      }

      // 新下载：流式排空响应体（原生已同步写盘）。只累加字节数拿进度，
      // chunk 用完即弃，绝不保存 —— JS 内存不随下载增长。
      const cl = U.num(res.headers.get('Content-Length'));
      const total = (cl && cl > 0) ? cl : (U.num(meta.size) || 0);
      state.hasTotal = total > 0;

      const reader = (res.body && typeof res.body.getReader === 'function')
        ? res.body.getReader()
        : null;
      if (!reader) {
        // 极端降级：环境无流式能力时让请求走完（原生已落盘），JS 不读任何数据
        return;
      }
      let received = 0;
      const pump = function () {
        return reader.read().then(function (step) {
          if (step.done) return;
          received += step.value ? step.value.byteLength : 0;
          if (state.hasTotal) {
            state.progress = Math.min(99, (received / total) * 100);
          }
          if (state.phase === 'downloading') {
            updateProgressDom();
            setBarText(state.hasTotal ? '正在下载 ' + Math.round(state.progress) + '%' : '正在下载…');
          }
          return pump();
        });
      };
      return pump();
    }).then(function () {
      // 流已排空 = 原生写盘完成；JS 从未持有完整 APK 数据
      state.progress = 100;
      state.phase = 'downloaded';
      renderPanel();
      setBarText('安装包已下载，点「安装」');
      TG.toast(state.cached ? '安装包已缓存，点「安装」' : '安装包已下载，点「安装」');
    }).catch(function (err) {
      state.phase = 'failed';
      state.error = '下载失败：' + (err && err.message ? err.message : '网络异常');
      renderPanel();
      setBarText('下载失败，可换线路重试');
      TG.toast('下载失败，可换线路重试', 'warn');
    });
  }

  /* ==========================================================================
   * 6. PWA：waiting worker
   * ========================================================================== */

  function watchServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then(function (reg) {
      const notify = function () {
        if (!reg.waiting) return;
        state.waiting = true;
        showBar('新版本已就绪，重启生效');
        const el = bar();
        if (el) {
          el.innerHTML = '<span class="tg-updbar__text">新版本已就绪，重启生效</span>' +
            '<button class="tg-updbar__btn" type="button" data-action="update-reload">重启</button>';
        }
      };
      notify();
      reg.addEventListener('updatefound', function () {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener('statechange', notify);
      });
    }).catch(function () {
      /* SW 不可用：忽略，不影响 App 内更新 */
    });
  }

  function reloadWithWaiting() {
    const apply = function () {
      window.location.reload();
    };
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
      navigator.serviceWorker.getRegistration().then(function (reg) {
        if (reg && reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          setTimeout(apply, 300);
          return;
        }
        apply();
      }).catch(apply);
      return;
    }
    apply();
  }

  /* ==========================================================================
   * 7. 事件
   * ========================================================================== */

  ui.on('update-open', function () {
    openPanel();
  });

  ui.on('update-check', function () {
    check(true).then(function (res) {
      if (res && res.hasUpdate) openPanel();
    });
  });

  ui.on('update-download', function () {
    download();
  });

  // 换线路重试：原生下载器每次请求自动轮换到下一个镜像，残包走 Range 续传，用户零操作
  ui.on('update-retry-line', function () {
    TG.toast('正在切换下载线路重试…');
    download();
  });

  ui.on('update-install', function () {
    // 原生层 /api/app/install：校验已下载 APK 文件存在且大小一致后，
    // 通过 FileProvider 调起系统安装器
    TG.api.get('/api/app/install').then(function (env) {
      if (!env || !env.ok) {
        const msg = (env && env.data && env.data.message) || '安装失败，请重试';
        TG.toast(msg, 'warn');
      }
      // 成功时系统安装器弹窗已调起，无需前端额外操作
    }).catch(function () {
      TG.toast('安装失败，请重试', 'warn');
    });
  });

  ui.on('update-later', function () {
    const top = ui.stack.top();
    if (top && top.name === 'sheet') ui.stack.pop();
  });

  ui.on('update-reload', function () {
    reloadWithWaiting();
  });

  TG.update = {
    check: check,
    open: openPanel,
    state: function () {
      return state.phase;
    },
    meta: function () {
      return state.meta;
    },
    localVersion: localVersion,
    init: function () {
      // QA 注入：?demo=update 伪造一个可用更新（只在调试入口生效）
      const q = (function () {
        try {
          return new URLSearchParams(window.location.search);
        } catch (err) {
          return null;
        }
      })();
      if (q && q.get('demo') === 'update') {
        state.meta = {
          ok: true,
          version: '2.1.0',
          versionCode: 3,
          releasedAt: '2026-12-20',
          size: 18432000,
          changelog: ['发现页改为信息流，按「推荐 / 最新 / 热榜」浏览', '播放器支持定时关闭与音色切换', '修复签到面板刷新后偶发空白'],
          apkUrl: '/update/app.apk',
          force: false
        };
        state.phase = 'available';
        showBar('发现新版本 v2.1.0 · 查看');
        // 默认连面板一起打开（截图/走查用）；?panel=0 只看顶部细条
        if (q.get('panel') !== '0') {
          setTimeout(function () {
            openPanel();
          }, 300);
        }
        return;
      }
      setTimeout(function () {
        check(false);
      }, CHECK_DELAY);
      watchServiceWorker();
    }
  };
})(window.TG = window.TG || {});
