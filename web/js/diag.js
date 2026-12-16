/**
 * diag.js — 诊断日志（P0-8）
 *
 * 三层契约见 docs/api-diag-contract.md：
 *   ① 环形缓冲只本机留存，永不自动上传；
 *   ② 用户点「一键上报」才打包（≤512KB）+ 脱敏 + 预览；
 *   ③ POST /api/diag → 代理本地落盘 + COS 私有 talkghost/diag/<traceId>.json，回执短哈希。
 *
 * 隐私：不采 token 明文 / 密码 / 验证码 / 正文原文；登录态只记 loggedIn 布尔。
 */
(function (TG) {
  'use strict';

  const LOG_KEY = 'tg_diag_log';
  const QUEUE_KEY = 'tg_diag_queue';
  const MAX_ITEMS = 200;
  const MAX_BYTES = 1024 * 1024;
  const MAX_AGE = 7 * 24 * 3600 * 1000;
  const MAX_QUEUE = 5;
  // 公网 IP 抓取的前端兜底超时（代理侧已 4s，这里再兜一层防请求悬挂）。
  const IP_TIMEOUT_MS = 4500;

  let errors = [];
  let http = [];
  let actions = [];
  let inited = false;

  function read(key, fallback) {
    try {
      return TG.store.get(key, fallback) || fallback;
    } catch (err) {
      return fallback;
    }
  }

  function write(key, value) {
    try {
      TG.store.set(key, value);
    } catch (err) { /* 配额满时只保留内存 */ }
  }

  function compact(list) {
    const now = Date.now();
    const kept = list.filter(function (x) {
      return x && (typeof x.ts !== 'number' || now - x.ts <= MAX_AGE);
    });
    while (kept.length > MAX_ITEMS) kept.shift();
    let size = 0;
    while (kept.length && size + JSON.stringify(kept[0]).length > MAX_BYTES) kept.shift();
    return kept;
  }

  function record(kind, item) {
    const entry = Object.assign({ ts: Date.now() }, item);
    if (kind === 'error') {
      const fp = String(entry.name || '') + '|' + String(entry.message || '').slice(0, 80);
      const hit = errors.filter(function (e) { return e.fingerprint === fp; })[0];
      if (hit) {
        hit.repeatCount = (hit.repeatCount || 1) + 1;
        hit.ts = entry.ts;
        return;
      }
      errors.push({
        fingerprint: fp, name: String(entry.name || 'Error'),
        message: String(entry.message || '').slice(0, 500),
        stack: String(entry.stack || '').slice(0, 8192),
        source: entry.source || 'js', repeatCount: 1, ts: entry.ts
      });
    } else if (kind === 'http') {
      http.push({
        endpoint: String(entry.endpoint || '').slice(0, 120),
        method: String(entry.method || 'POST').slice(0, 8),
        status: Number(entry.status) || 0,
        ms: Number(entry.ms) || 0,
        ok: !!entry.ok, retry: Number(entry.retry) || 0,
        errorReason: String(entry.errorReason || '').slice(0, 200)
      });
      if (http.length > 100) http.shift();
    } else if (kind === 'action') {
      actions.push({
        ts: entry.ts, action: String(entry.action || '').slice(0, 60),
        targetId: String(entry.targetId || '').slice(0, 120)
      });
      if (actions.length > 20) actions.shift();
    }
    flush();
  }

  function flush() {
    write(LOG_KEY, compact([].concat(errors, http, actions)));
  }

  function restore() {
    const saved = read(LOG_KEY, []);
    if (!Array.isArray(saved)) return;
    saved.forEach(function (x) {
      if (!x) return;
      if (x.fingerprint) errors.push(x);
      else if (x.endpoint) http.push(x);
      else if (x.action) actions.push(x);
    });
    errors = compact(errors);
    http = http.slice(-100);
    actions = actions.slice(-20);
  }

  function traceId() {
    const d = new Date();
    const p = function (n) { return String(n).padStart(2, '0'); };
    const stamp = String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    const rand = Math.random().toString(16).slice(2, 6).padEnd(4, '0');
    const code = meta('tg-app-version-code', '30102');
    return 'tg31-' + stamp + '-' + String(code).padStart(5, '0') + '-' + rand;
  }

  function meta(name, fallback) {
    const el = document.querySelector('meta[name="' + name + '"]');
    return el ? (el.getAttribute('content') || fallback) : fallback;
  }

  function buildReport() {
    const session = TG.state.get('session') || {};
    const st = TG.state.get('network') || {};
    return {
      schema: 1,
      traceId: traceId(),
      parentTraceId: '',
      build: {
        appVersion: meta('tg-app-version', '3.1.2'),
        versionCode: Number(meta('tg-app-version-code', '30102')) || 30102,
        assetBuild: meta('tg-asset-build', '30102'),
        proxyVersion: meta('tg-app-version', '3.1.2')
      },
      device: {
        model: String(navigator.userAgent || '').slice(0, 120),
        osVersion: '', webviewVersion: '',
        screen: window.screen ? (window.screen.width + 'x' + window.screen.height) : '',
        lang: navigator.language || 'zh-CN'
      },
      runtime: {
        platform: 'android',
        theme: document.getElementById('app') && document.getElementById('app').classList.contains('light') ? 'light' : 'dark',
        online: !!st.online, proxyOk: !!st.proxy, apiBase: '127.0.0.1:18099'
      },
      // 只记布尔与用户 id，绝不写 token / 验证码 / 正文
      auth: { loggedIn: !!session.ok, userId: Number(session.user && session.user.id) || 0, tokenPresent: false, tokenLen: 0 },
      route: {
        tab: TG.state.get('tab') || '',
        layer: (TG.state.get('overlay') || []).map(function (o) { return o && o.name; }).filter(Boolean).join(',')
      },
      // TODOS T05 · 灰度观测（无凭证）：deviceId / 版本 / 各 flag 命中 / 配置来源
      gray: (function () {
        const snap = (TG.gray && typeof TG.gray.snapshot === 'function')
          ? TG.gray.snapshot()
          : { deviceId: '', version: '', versionCode: 0, flags: {}, source: 'none', fetchedAt: 0 };
        return {
          deviceId: String(snap.deviceId || ''),
          version: String(snap.version || ''),
          versionCode: Number(snap.versionCode) || 0,
          flags: snap.flags && typeof snap.flags === 'object' ? snap.flags : {},
          source: String(snap.source || 'none'),
          fetchedAt: Number(snap.fetchedAt) || 0
        };
      })(),
      errors: errors.slice(-200),
      http: http.slice(-100),
      actions: actions.slice(-20),
      meta: { diagEnabled: true, cacheSize: JSON.stringify(read(LOG_KEY, [])).length, fontScale: 1, crashGuardFired: false }
    };
  }

  function init() {
    if (inited) return;
    inited = true;
    restore();
    window.addEventListener('error', function (ev) {
      record('error', { name: ev.name || 'Error', message: ev.message, stack: ev.error && ev.error.stack, source: 'js' });
    });
    window.addEventListener('unhandledrejection', function (ev) {
      const r = ev.reason || {};
      record('error', { name: r.name || 'UnhandledRejection', message: r.message || String(r), stack: r.stack, source: 'promise' });
    });
    // api.call 记录：只记 endpoint / 状态 / 耗时，不记请求体与响应体
    if (TG.api && TG.api.call) {
      const orig = TG.api.call;
      TG.api.call = function (endpoint, params, opts) {
        const t0 = Date.now();
        return orig.call(TG.api, endpoint, params, opts).then(function (env) {
          record('http', {
            endpoint: endpoint, method: 'POST', status: env && env.status || 0,
            ms: Date.now() - t0, ok: !!(env && env.ok),
            errorReason: env && !env.ok ? String(env.reason || env.message || '').slice(0, 200) : ''
          });
          return env;
        }, function (err) {
          record('http', { endpoint: endpoint, method: 'POST', status: 0, ms: Date.now() - t0, ok: false, errorReason: String(err && err.message || 'network') });
          throw err;
        });
      };
    }
    // /api/tts 走 request() 而不是 TG.api.call()，此前诊断日志完全看不到朗读请求，
    // 导致「TTS 请求 0 条」的假象。这里补记端点/音色/状态（不记文本与音频）。
    if (TG.api && TG.api.tts) {
      const origTts = TG.api.tts;
      TG.api.tts = function (params, signal) {
        const t0 = Date.now();
        const voice = String((params && params.voice) || '').slice(0, 80);
        return origTts.call(TG.api, params, signal).then(function (env) {
          record('http', {
            endpoint: '/api/tts', method: 'POST', status: env && env.status || 0,
            ms: Date.now() - t0, ok: !!(env && env.ok), voice: voice,
            errorReason: env && !env.ok ? String(env.reason || env.message || '').slice(0, 200) : ''
          });
          return env;
        }, function (err) {
          record('http', {
            endpoint: '/api/tts', method: 'POST', status: 0, ms: Date.now() - t0,
            ok: false, voice: voice, errorReason: String(err && err.message || 'network')
          });
          throw err;
        });
      };
    }
    document.addEventListener('click', function (ev) {
      const el = ev.target && ev.target.closest && ev.target.closest('[data-action]');
      if (!el) return;
      record('action', { action: el.getAttribute('data-action') || '', targetId: el.getAttribute('data-id') || '' });
    }, true);
  }

  function pending() {
    const q = read(QUEUE_KEY, []);
    return Array.isArray(q) ? q.length : 0;
  }

  function queue(report) {
    const q = read(QUEUE_KEY, []);
    q.push(report);
    while (q.length > MAX_QUEUE) q.shift();
    write(QUEUE_KEY, q);
  }

  /**
   * 抓一次终端公网 IP（仅用户主动点「一键上报」时调用，best-effort）。
   * 前端只请求同源本地代理 /api/myip，由代理出网；超时 / 离线 / 解析失败
   * 一律返回 'unavailable'，Promise 永不 reject，绝不阻塞诊断正文上报。
   */
  function fetchPublicIp() {
    if (!window.fetch) return Promise.resolve('unavailable');
    let timer = null;
    const timeout = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve('unavailable'); }, IP_TIMEOUT_MS);
    });
    const request = window.fetch('/api/myip', { method: 'GET', cache: 'no-store' })
      .then(function (res) { return res.json().catch(function () { return null; }); })
      .then(function (env) {
        const ip = env && env.ok && env.data ? env.data.ip : '';
        return typeof ip === 'string' && /^[0-9A-Fa-f:.]{1,45}$/.test(ip) ? ip : 'unavailable';
      })
      .catch(function () { return 'unavailable'; });
    return Promise.race([request, timeout]).then(function (ip) {
      if (timer !== null) clearTimeout(timer);
      return ip || 'unavailable';
    });
  }

  /** 打包并上报；成功返回 {ok:true,receipt}，失败进队列并返回 {ok:false,message}。 */
  function upload(report) {
    const payload = report || buildReport();
    // buildReport 保持同步；IP 在这里异步补齐后再 POST。抓取失败也照常上报。
    return fetchPublicIp().then(function (publicIp) {
      const existing = payload.network && payload.network.publicIp;
      // 队列重试时保留上次已抓到的真实 IP，不被离线重试覆盖成 unavailable。
      if (!existing || existing === 'unavailable') payload.network = { publicIp: publicIp };
      return postReport(payload);
    });
  }

  /** 真正提交诊断包：保留 512KB 预检、回执、队列重试与原有降级语义。 */
  function postReport(payload) {
    const body = JSON.stringify(payload);
    if (body.length > 512 * 1024) return Promise.resolve({ ok: false, message: '日志超过 512KB，已保留本地' });
    if (!window.fetch) return Promise.resolve({ ok: false, message: '当前环境不支持上报' });
    return fetch('/api/diag', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: body
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, message: '回执解析失败' }; });
    }).then(function (env) {
      if (env && env.ok && env.receipt) return { ok: true, receipt: env.receipt };
      queue(payload);
      return { ok: false, message: (env && env.message) || '上报失败，已加入待上报队列' };
    }).catch(function () {
      queue(payload);
      return { ok: false, message: '离线，已加入待上报队列' };
    });
  }

  function retryQueue() {
    const q = read(QUEUE_KEY, []);
    if (!Array.isArray(q) || !q.length) return Promise.resolve({ ok: true, left: 0 });
    const next = q[0];
    return upload(next).then(function (res) {
      if (!res.ok) return { ok: false, left: q.length, message: res.message };
      const rest = q.slice(1);
      write(QUEUE_KEY, rest);
      return { ok: true, receipt: res.receipt, left: rest.length };
    });
  }

  TG.diag = {
    init: init,
    buildReport: buildReport,
    upload: upload,
    pending: pending,
    retryQueue: retryQueue,
    recordAction: function (a, id) { record('action', { action: a, targetId: id }); }
  };
})(window.TG = window.TG || {});
