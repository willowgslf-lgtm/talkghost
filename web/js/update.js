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
  const BG_POLL_MS = 3000;

  const state = {
    phase: 'idle',
    meta: null,          // 远端版本信息
    progress: 0,
    bytes: 0,            // 已下载字节；total 未知时作为可见进度反馈（U.fmtSize 格式化）
    error: '',
    cached: false,       // 原生返回的缓存命中标记
    waiting: false,      // PWA 有 waiting worker
    manual: false,
    hasTotal: false,     // 下载总大小是否已知（Content-Length / meta.size）
    // 两个正交字段：状态枚举 idle|checking|latest|available|downloading|failed|downloaded 不变。
    bgMode: false,       // true = 系统 DownloadManager 驱动（Android）；false = 旧流式路径
    bgId: 0,             // 当前 DownloadManager downloadId
    // COS 兜底：记录已经自动切过兜底源的版本号。GitHub 主源失败时每版本只自动切一次，
    // 兜底再次失败就停在失败态，绝不循环重试。
    fallbackVersion: ''
  };
  let bgTimer = null;   // 仅「可见 + downloading + bgMode」时才存在（面板开不开都刷新细条）
  let notifyAsked = false;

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
    // 迷你进度条常驻 DOM，CSS 默认隐藏；仅 downloading 时由 setBarProgress() 点亮。
    el.innerHTML = '<span class="tg-updbar__text">' + esc(text) + '</span>' +
      '<span class="tg-updbar__mini" id="tg-updbar-mini"><i id="tg-updbar-bar"></i></span>' +
      '<button class="tg-updbar__btn" type="button" data-action="update-open">查看</button>';
    el.hidden = false;
  }

  function hideBar() {
    const el = bar();
    if (el) { el.hidden = true; setClass(el, 'is-downloading', false); }
  }

  /** 只更新顶部细条文案，保留细条内的按钮（下载/重启等）。 */
  function setBarText(text) {
    const el = bar();
    if (!el || el.hidden) return;
    const span = el.querySelector('.tg-updbar__text');
    if (span) span.textContent = text;
  }

  /** 兼容极简 DOM stub（无 classList）：用字符串 className 保持 class 同步。 */
  function setClass(el, cls, on) {
    if (!el) return;
    const parts = String(el.className || '').split(/\s+/).filter(Boolean);
    const idx = parts.indexOf(cls);
    if (on && idx < 0) parts.push(cls);
    if (!on && idx >= 0) parts.splice(idx, 1);
    el.className = parts.join(' ');
  }

  /** 面板下载提示：有 total 显示百分比；无 total 显示持续增长的字节数，绝不落回死 0%。 */
  function panelHintText() {
    if (state.hasTotal) return '正在下载 ' + Math.round(state.progress) + '%';
    const b = U.num(state.bytes) || 0;
    if (b > 0) return (state.bgMode ? '后台下载中' : '正在下载') + ' · 已下载 ' + U.fmtSize(b);
    return state.bgMode ? '后台下载中…' : '正在下载…';
  }

  /** 顶部细条迷你进度：确定百分比条 / indeterminate 滑块；不打开面板也能看到在动。 */
  function setBarProgress() {
    const el = bar();
    if (!el || el.hidden) return;
    const mini = el.querySelector ? el.querySelector('.tg-updbar__mini') : null;
    const miniBar = (typeof document !== 'undefined') ? document.getElementById('tg-updbar-bar') : null;
    if (!mini || !miniBar) return;
    if (state.phase !== 'downloading') {
      setClass(el, 'is-downloading', false);
      setClass(mini, 'is-indeterminate', false);
      return;
    }
    setClass(el, 'is-downloading', true);
    if (state.hasTotal) {
      setClass(mini, 'is-indeterminate', false);
      miniBar.style.width = Math.round(state.progress) + '%';
    } else {
      setClass(mini, 'is-indeterminate', true);
      miniBar.style.width = '';   // 交给 CSS indeterminate 滑块，避免 inline 0% 覆盖动画
    }
  }

  /* ==========================================================================
   * 3. 面板
   * ========================================================================== */

  function sizeText(bytes) {
    const n = U.num(bytes);
    if (n === null || n <= 0) return '';
    return U.fmtSize(n);
  }

  /** 面板已打开时同步刷新内容（版本状态 + 开关勾选态），不重播外壳动画。 */
  function refreshOpenPanel() {
    if (typeof document === 'undefined') return;
    if (!document.querySelector || !document.querySelector('.tg-upd')) return;
    renderPanel();
  }

  function panelBody() {
    const m = state.meta || {};
    const list = Array.isArray(m.changelog) && m.changelog.length
      ? '<ul class="tg-upd__list">' + m.changelog.map(function (line) {
        return '<li>' + esc(String(line)) + '</li>';
      }).join('') + '</ul>'
      : '<div class="tg-upd__hint">开发者没有写更新说明。</div>';
    const shownVersion = m.version || localVersion();
    const rows = '<div class="tg-upd__meta">' +
      '<span>v' + esc(shownVersion) + '</span>' +
      (sizeText(m.size) ? '<span>' + esc(sizeText(m.size)) + '</span>' : '') +
      (m.releasedAt ? '<span>' + esc(String(m.releasedAt).slice(0, 10)) + '</span>' : '') +
      '</div>';

    // T00：拓展功能包开关固定落在检查更新面板顶部（用户原话「检查更新那一栏多一个自主选项」）。
    // 勾选即生效、随时可关；开关本身不联网。
    const addonOn = !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
    const addonBlock = '<div class="tg-addon">' +
      '<label class="tg-addon__row">' +
        '<input class="tg-addon__check" type="checkbox" data-action="addon-toggle"' + (addonOn ? ' checked' : '') + ' />' +
        '<span class="tg-addon__label">启用拓展功能包</span>' +
      '</label>' +
      '<div class="tg-addon__desc">鬼市 / 站点收藏 / 积分明细榜 / 公告关于 / 关注粉丝 / 多类型搜索' +
      ' / 任务中心 / 文档中心 / 问答频道 / 友情链接。' +
      '关闭时 App 保持简约版，不显示上述功能，也不会联网获取其内容；开启后立即显示。</div>' +
      '</div>';

    let action = '';
    if (state.phase === 'downloaded') {
      // 终态显式 100% 条：让用户明确看到"下载完成"而非中途停住。
      action = '<div class="tg-upd__progress"><i style="width:100%"></i></div>' +
        '<button class="tg-btn tg-btn--primary tg-btn--block" type="button" data-action="update-install">' +
        icon('i-check') + '<span>安装</span></button>' +
        '<div class="tg-upd__hint">已下载完成，点击安装，在系统弹窗中确认。</div>';
    } else if (state.phase === 'downloading') {
      // 稳定 id：进度回调用 DOM 属性直改，不重建整个 sheet（否则滑入动画反复播放导致晃动）。
      // 无 total 时用 is-indeterminate 循环动画 + 已下载字节数，绝不显示死 0% 条。
      const ind = state.hasTotal ? '' : ' is-indeterminate';
      action = '<div class="tg-upd__progress' + ind + '" id="tg-upd-progress"><i id="tg-upd-bar" style="width:' +
        (state.hasTotal ? Math.round(state.progress) : 0) + '%"></i></div>' +
        '<div class="tg-upd__hint" id="tg-upd-hint-text">' + panelHintText() + '</div>' +
        (state.bgMode
          ? '<div class="tg-upd__hint">后台下载中 v' + esc(String(m.version || '')) +
            ' · 可切到其他应用，完成后点通知安装</div>'
          : '');
    } else if (state.phase === 'failed') {
      action = '<button class="tg-btn tg-btn--primary tg-btn--block" type="button" data-action="update-download">重新下载</button>' +
        '<button class="tg-btn tg-btn--block" type="button" data-action="update-retry-line">换线路重试</button>' +
        '<div class="tg-upd__hint is-warn">' + esc(state.error || '下载失败') + '</div>';
    } else if (state.phase === 'latest' || state.phase === 'idle') {
      // 无新版本也要能稳定到达开关：面板照开，只给「已是最新」与重新检查入口。
      action = '<div class="tg-upd__hint">当前已是最新版本 v' + esc(localVersion()) + '。</div>' +
        '<button class="tg-btn tg-btn--block" type="button" data-action="update-check">重新检查</button>';
    } else if (!m.apkUrl) {
      action = '<button class="tg-btn tg-btn--block" type="button" disabled>安装包暂未上传</button>' +
        '<div class="tg-upd__hint">发布者还没把 app.apk 放进 update/ 目录。</div>';
    } else {
      action = '<button class="tg-btn tg-btn--primary tg-btn--block" type="button" data-action="update-download">立即更新</button>';
    }

    const close = m.force
      ? ''
      : '<button class="tg-btn tg-btn--ghost tg-btn--block" type="button" data-action="update-later">稍后</button>';

    const head = (state.phase === 'latest' || state.phase === 'idle') ? '版本与拓展功能' : '发现新版本';
    return '<div class="tg-upd">' +
      addonBlock +
      '<div class="tg-upd__head">' + head + '</div>' +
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
    const el = document.getElementById('tg-upd-bar');
    if (el) {
      if (state.hasTotal) {
        setClass(el, 'is-indeterminate', false);
        el.style.width = pct + '%';
      } else {
        setClass(el, 'is-indeterminate', true);
        el.style.width = '';   // 交给 CSS indeterminate 滑块，避免 inline 0% 覆盖动画
      }
    }
    // 容器 class 必须同步：初始 renderPanel 可能据 d.size 判定 hasTotal=true，
    // 但 DownloadManager 随后上报 total=0，此时要切回 indeterminate，否则 CSS 选择器不匹配。
    const container = document.getElementById('tg-upd-progress');
    if (container) setClass(container, 'is-indeterminate', !state.hasTotal);
    const hint = document.getElementById('tg-upd-hint-text');
    if (hint) hint.textContent = panelHintText();
    // 顶部细条同步刷新：面板没打开时用户也能看到进度/字节数在动。
    setBarProgress();
  }

  function openPanel(opts) {
    const o = opts || {};
    // T00：开关在面板内，故面板「总是可打开」；idle 态先渲染、再异步检查版本。
    // skipCheck=true 供调用方已经主动 check(true) 的场景，避免重复请求。
    if (!state.meta && state.phase === 'idle' && !o.skipCheck) check(true);
    renderPanel();
    ui.stack.push('sheet', { kind: 'update' });
    // 打开面板立刻查一次；轮询由 shouldPoll() 统一决定（可见即启动，不再依赖面板打开）。
    if (state.bgMode && state.phase === 'downloading') {
      refreshBgProgress();
      maybeStartPolling();
    }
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
    // TODOS T04：并行刷新灰度配置（TG.gray 内部吞异常），不阻塞、不改变更新链路任何行为。
    if (TG.gray && typeof TG.gray.load === 'function') {
      try {
        const pending = TG.gray.load();
        if (pending && typeof pending.catch === 'function') pending.catch(function () {});
      } catch (err) { /* 灰度失败绝不影响检查更新 */ }
    }
    return TG.api.get('/api/app/version').then(function (env) {
      if (!env.ok || !env.data) {
        state.phase = 'idle';
        if (manual) TG.toast('检查更新失败，请稍后再试', 'warn');
        refreshOpenPanel();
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
      refreshOpenPanel();
      return { ok: true, hasUpdate: has, meta: meta };
    });
  }

  /* ==========================================================================
   * 5. 下载（Android 主路径 = 系统 DownloadManager；其余回退旧流式）
   * ========================================================================== */

  /**
   * 只有 http(s) 直链才交给系统下载器；相对路径 / demo 路径一律走旧流式。
   * 云端应急开关：version.json 显式 bgDownloadEnabled:false 时强制走旧 save-apk 流式，
   * 用于后台下载器故障时无需发版即可全量切线路；字段缺省 / true 行为完全不变。
   */
  function isBgEligible() {
    if (state.meta && state.meta.bgDownloadEnabled === false) return false;
    return /^https?:\/\//i.test(String((state.meta && state.meta.apkUrl) || ''));
  }

  /** 首次点更新时申请通知权限；拒绝也照常下载，只是没有通知栏进度。 */
  function askNotifyOnce() {
    if (notifyAsked) return;
    notifyAsked = true;
    try {
      if (window.TGNative && typeof window.TGNative.requestNotifyPermission === 'function') {
        window.TGNative.requestNotifyPermission();
      }
    } catch (err) {
      /* 非 Capacitor 环境 / 老壳没有该桥：忽略 */
    }
  }

  /** 三条件成立即轮询：后台驱动 + downloading + 页面可见。面板开不开都刷新细条。 */
  function shouldPoll() {
    return state.bgMode && state.phase === 'downloading' &&
      !!(document.visibilityState !== 'hidden' && !document.hidden);
  }

  function stopBgPolling() {
    if (bgTimer !== null) {
      clearInterval(bgTimer);
      bgTimer = null;
    }
  }

  function maybeStartPolling() {
    if (bgTimer !== null && shouldPoll()) return;
    stopBgPolling();
    if (!shouldPoll()) return;
    bgTimer = setInterval(function () {
      // 条件随时可能失效（隐藏 / 关面板 / 到终态），每拍复查，绝不后台空转。
      if (!shouldPoll()) { stopBgPolling(); return; }
      refreshBgProgress();
    }, BG_POLL_MS);
  }

  /** 新 download() 只做编排；系统下载器不可用或非 http(s) 时回退逐字保留的 downloadStream()。 */
  function download(retry) {
    const meta = state.meta;
    if (!meta || !meta.apkUrl) {
      TG.toast('安装包暂未上传', 'warn');
      return;
    }
    stopBgPolling();
    state.bgMode = false;
    state.bgId = 0;
    if (!isBgEligible()) {
      downloadStream();
      return;
    }
    // retry 透传数字：1=换线路，2=GitHub 失败后的一次性 COS 兜底；0=默认 GitHub 主源。
    startBgDownload(retry ? Number(retry) : 0);
  }

  /** 发起 / 复用系统后台下载；unsupported 或任何错误都回退旧流式路径。 */
  function startBgDownload(retry) {
    askNotifyOnce();
    // 普通触发不带参数（同一版本锁定同一镜像，重复点击可复用在途任务）；
    // 「换线路重试」带 retry=1 前进到下一镜像；「COS 兜底」带 retry=2 切 fallbackApkUrl。
    const mode = Number(retry) || 0;
    const path = '/api/app/download-bg' + (mode ? '?retry=' + mode : '');
    if (mode === 2) state.fallbackVersion = String((state.meta && state.meta.version) || '');
    return TG.api.get(path).then(function (env) {
      const d = env && env.data;
      // 注意：HTTP 200 + {ok:false, unsupported:true} 在 api.js 里会是 env.ok=true，
      // 因此必须同时检查 data.ok / data.unsupported，否则 PWA 会误进后台分支。
      if (!env || !env.ok || !d || !d.ok || d.unsupported) {
        downloadStream();
        return env;
      }
      state.bgMode = true;
      state.bgId = Number(d.downloadId) || 0;
      state.phase = 'downloading';
      state.progress = 0;
      state.error = '';
      state.cached = !!d.cached;
      state.hasTotal = Number(d.size) > 0;
      const ver = String((state.meta && state.meta.version) || '');
      showBar((d.cached ? '安装包已缓存' : '后台下载中') + ' v' + ver + ' · 点此查看');
      renderPanel();
      if (d.cached && Number(d.downloadId) === 0) {
        // 文件已过原生校验：不轮询，直接置为可安装。
        state.progress = 100;
        state.hasTotal = true;
        state.phase = 'downloaded';
        renderPanel();
        setBarProgress();
        setBarText('安装包已下载，点「安装」');
        stopBgPolling();
        return env;
      }
      refreshBgProgress();
      maybeStartPolling();
      return env;
    }).catch(function () {
      downloadStream();
      return null;
    });
  }

  /** 回前台 / 打开面板 / 面板可见时查一次进度；终态立即停轮询。 */
  function refreshBgProgress() {
    if (!state.bgMode || state.phase !== 'downloading') return Promise.resolve(null);
    const id = state.bgId > 0 ? '?id=' + encodeURIComponent(String(state.bgId)) : '';
    return TG.api.get('/api/app/download-status' + id).then(function (env) {
      const d = env && env.ok ? (env.data || {}) : ((env && env.data) || {});
      if (!env || !env.ok || d.state === 'missing') {
        if (d.state === 'missing') TG.toast('记录已丢失，请重新下载', 'warn');
        stopBgPolling();
        return env;
      }
      if (d.state === 'running') {
        const total = Number(d.total) || 0;
        const n = Number(d.progress);
        // 后端 bytes 字段：total 未知时作为"可见且随时间变化"的进度反馈。
        state.bytes = Math.max(0, U.num(d.bytes) || 0);
        state.hasTotal = total > 0 && isFinite(n) && n >= 0;
        state.progress = state.hasTotal ? Math.max(0, Math.min(99, n)) : -1;
        updateProgressDom();
        const ver = String((state.meta && state.meta.version) || '');
        setBarText(state.hasTotal
          ? '后台下载中 v' + ver + ' · ' + Math.round(state.progress) + '%'
          : (state.bytes > 0
            ? '后台下载中 v' + ver + ' · 已下载 ' + U.fmtSize(state.bytes)
            : '后台下载中 v' + ver + ' · 点此查看'));
        maybeStartPolling();
        return env;
      }
      if (d.state === 'success') {
        stopBgPolling();
        if (d.verified) {
          state.progress = 100;
          state.hasTotal = true;
          if (U.num(d.bytes) > 0) state.bytes = U.num(d.bytes);
          state.phase = 'downloaded';
          renderPanel();
          setBarProgress();
          setBarText('安装包已下载，点「安装」');
          TG.toast('安装包已下载，点通知或面板安装');
        } else {
          state.phase = 'failed';
          state.error = '安装包校验失败，请重新下载';
          renderPanel();
          setBarProgress();
          setBarText('安装包校验失败，请重新下载');
        }
        return env;
      }
      if (d.state === 'failed') {
        stopBgPolling();
        const ver = String((state.meta && state.meta.version) || '');
        // GitHub 主源失败 → 自动切 COS 兜底一次（每版本仅一次，兜底再失败就停在失败态）。
        // canFallback 由 Router 依据 fallbackApkUrl 下发；fallbackVersion 保证无循环。
        if (d.canFallback === true && state.fallbackVersion !== ver) {
          state.fallbackVersion = ver;
          TG.toast('主线路下载失败，正在切换备用源重试…');
          setBarText('主线路下载失败，正在切换备用源…');
          startBgDownload(2);
          return env;
        }
        state.phase = 'failed';
        state.error = '下载失败：' + String(d.reason || '网络异常');
        renderPanel();
        setBarProgress();
        setBarText('下载失败，可换线路重试');
        return env;
      }
      return env;
    }).catch(function () {
      // 查询失败不中断下载：系统仍在下，下次可见 / 面板轮询再查。
      return null;
    });
  }

  /** 旧流式下载（原 download() 逐字保留）：PWA / Python / demo / unsupported 回退。 */
  function downloadStream() {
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
          state.bytes = received;
          if (state.hasTotal) {
            state.progress = Math.min(99, (received / total) * 100);
          }
          if (state.phase === 'downloading') {
            updateProgressDom();
            setBarText(state.hasTotal
              ? '正在下载 ' + Math.round(state.progress) + '%'
              : '正在下载 · 已下载 ' + U.fmtSize(received));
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

  ui.on('addon-toggle', function () {
    if (!TG.addon || typeof TG.addon.toggle !== 'function') {
      TG.toast('当前版本不支持拓展功能包', 'warn');
      return;
    }
    TG.addon.toggle();
    // set() 已广播 tg:addon 触发托盘重绘；这里同步刷新面板里的勾选框。
    refreshOpenPanel();
  });

  // 外部（QA 深链 / 其它入口）改动开关时，面板内勾选态也保持同步。
  if (TG.addon && typeof TG.state.sub === 'function') {
    TG.state.sub('addon', function () { refreshOpenPanel(); });
  }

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

  // 换线路重试：后台路径带 retry=1，Router 才轮换镜像并清残包；旧路径仍走 Range 续传
  ui.on('update-retry-line', function () {
    stopBgPolling();
    TG.toast('正在切换下载线路重试…');
    download(true);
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
    // 面板关闭不再停轮询：App 仍可见，顶部细条需继续刷新；切后台由 visibilitychange 停表。
    const top = ui.stack.top();
    if (top && top.name === 'sheet') ui.stack.pop();
  });

  ui.on('update-reload', function () {
    reloadWithWaiting();
  });

  TG.update = {
    check: check,
    open: openPanel,
    /** 供契约测试断言云端应急开关；不改变调用行为。 */
    isBgEligible: isBgEligible,
    state: function () {
      return state.phase;
    },
    meta: function () {
      return state.meta;
    },
    localVersion: localVersion,
    /** 原生回跳时可调用：只查一次进度，不主动打开面板。 */
    refresh: refreshBgProgress,
    init: function () {
      // 回前台是三个查询时机之一；隐藏时绝不留后台轮询。
      document.addEventListener('visibilitychange', function () {
        if (document.hidden || document.visibilityState === 'hidden') {
          stopBgPolling();
          return;
        }
        if (state.bgMode && state.phase === 'downloading') {
          refreshBgProgress();
          maybeStartPolling();
        }
      });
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
