#!/usr/bin/env node
/**
 * 后台下载前端契约检查：仅用最小 TG/document 假环境加载 js/update.js（真源）。
 *
 * 覆盖：非 http(s) 回退旧流式、unsupported 回退、后台进度映射、success 必须 verified、
 * 失败/记录丢失、轮询四条件与终态停表、?demo=update 不受影响。
 * 运行：node tests/bg_download_contract_check.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'js', 'update.js'), 'utf8');

function harness(options) {
  const opts = options || {};
  const calls = [];
  const toasts = [];
  const handlers = {};
  const listeners = {};
  let intervalId = 0;
  const intervals = new Map();
  let panelOpen = false;

  const meta = Object.assign({
    version: '3.3.9', versionCode: 30309, releasedAt: '2026-12-15',
    size: 1000, apkUrl: 'https://example.com/app.apk', force: false, changelog: [],
  }, opts.meta || {});

  const state = {
    bgStart: { ok: true, status: 200, data: {
      ok: true, downloadId: 123, name: 'talkghost-3.3.9.apk',
      size: 1000, cached: false, reused: false, source: meta.apkUrl,
    } },
    bgStatus: { ok: true, status: 200, data: {
      ok: true, state: 'running', progress: 42, bytes: 420, total: 1000,
      reason: '', name: 'talkghost-3.3.9.apk', verified: false,
    } },
  };

  const barText = { textContent: '' };
  const barEl = {
    hidden: true, innerHTML: '',
    querySelector: function () { return barText; },
  };
  const sheetBody = { innerHTML: '' };
  const sheetEl = {
    innerHTML: '',
    querySelector: function (sel) { return sel === '.tg-sheet__body' ? sheetBody : null; },
  };
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: function (type, fn) { listeners[type] = fn; },
    createElement: function () { return barEl; },
    getElementById: function (id) {
      if (id === 'updbar') return barEl;
      if (id === 'app') return { appendChild: function () {} };
      if (id === 'tg-upd-bar') return panelOpen ? { style: {} } : null;
      if (id === 'tg-upd-hint-text') return panelOpen ? barText : null;
      return null;
    },
    querySelector: function (sel) {
      if (sel === '.tg-upd') return panelOpen ? sheetBody : null;
      if (sel.indexOf('meta[name=') === 0) return { getAttribute: function () { return '0'; } };
      return null;
    },
  };

  const stackEntries = [];
  const sandbox = {
    console, Date, Promise, URLSearchParams, Map, Set, Math, Number, String, Object, Array, JSON,
    setTimeout: function () { return 0; }, // 静默检查延时不真的等待
    clearTimeout: function () {},
    setInterval: function (fn, ms) {
      intervalId += 1;
      intervals.set(intervalId, { fn: fn, ms: ms });
      return intervalId;
    },
    clearInterval: function (id) { intervals.delete(id); },
    document: doc,
    navigator: {},
    fetch: function (url) {
      calls.push(url);
      return Promise.resolve({
        ok: true, status: 200,
        headers: { get: function () { return null; } },
        body: { getReader: function () {
          return { read: function () { return Promise.resolve({ done: true }); } };
        } },
      });
    },
  };
  sandbox.window = sandbox;
  sandbox.window.location = { search: opts.search || '' };
  sandbox.window.TGNative = opts.tgnative || null;
  sandbox.TG = {
    util: {
      esc: function (s) { return String(s); },
      icon: function () { return ''; },
      num: function (v) { const n = Number(v); return isFinite(n) ? n : null; },
      fmtSize: function (n) { return String(n) + 'B'; },
    },
    ui: {
      on: function (action, fn) { handlers[action] = fn; },
      layer: function () { return sheetEl; },
      stack: {
        push: function (name, entry) { stackEntries.push({ name: name, entry: entry }); panelOpen = true; },
        pop: function () { stackEntries.pop(); panelOpen = stackEntries.length > 0; },
        top: function () { return stackEntries.length ? { name: stackEntries[stackEntries.length - 1].name } : null; },
      },
    },
    api: {
      get: function (path) {
        calls.push(path);
        if (path === '/api/app/version') return Promise.resolve({ ok: true, status: 200, data: meta });
        if (path.indexOf('/api/app/download-bg') === 0) return Promise.resolve(state.bgStart);
        if (path.indexOf('/api/app/download-status') === 0) {
          // 支持函数式桩：按调用序返回不同状态，用于故障注入（GitHub 失败 → COS 成功）。
          const st = typeof state.bgStatus === 'function' ? state.bgStatus(path) : state.bgStatus;
          return Promise.resolve(st);
        }
        return Promise.resolve({ ok: true, status: 200, data: { ok: true } });
      },
    },
    toast: function (msg) { toasts.push(String(msg)); },
    bus: { emit: function () {} },
  };

  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'update.js' });
  return {
    TG: sandbox.TG, calls, toasts, handlers, listeners, intervals, state, meta,
    barText,
    openPanel: function () { panelOpen = true; },
    setHidden: function (hidden) {
      doc.hidden = hidden;
      doc.visibilityState = hidden ? 'hidden' : 'visible';
      if (listeners.visibilitychange) listeners.visibilitychange();
    },
    closePanel: function () { panelOpen = false; stackEntries.length = 0; },
  };
}

/** 等 fire-and-forget 的 fetch/reader 微任务链落地（jsdom 风格测试常用）。 */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push('PASS  ' + name);
    console.log('PASS  ' + name);
  } catch (err) {
    results.push('FAIL  ' + name + ' :: ' + err.message);
    console.error('FAIL  ' + name + ' :: ' + err.message);
    process.exitCode = 1;
  }
}

async function main() {
  // 1. 非 http(s) apkUrl（含 ?demo=update 的 /update/app.apk）绝不触发新路由
  {
    const h = harness({ meta: { apkUrl: '/update/app.apk' } });
    await h.TG.update.check(false);
    check('非 http(s) 回退旧流式 save-apk', function () {
      assert(h.calls.indexOf('/api/app/save-apk') >= 0, '应走 /api/app/save-apk');
      assert(h.calls.indexOf('/api/app/download-bg') < 0, '不得触发后台下载路由');
    });
  }

  // 2. 代理能力声明 unsupported（HTTP 200 + {ok:false,unsupported:true}）→ 回退
  {
    const h = harness();
    h.state.bgStart = { ok: true, status: 200, data: { ok: false, unsupported: true, message: '当前环境不支持后台下载' } };
    await h.TG.update.check(false);
    // 旧流式是 fire-and-forget 的 fetch 链，等微任务让收尾 .then 落地。
    await flush();
    check('unsupported 回退旧流式', function () {
      assert(h.calls.indexOf('/api/app/download-bg') >= 0);
      assert(h.calls.indexOf('/api/app/save-apk') >= 0, 'unsupported 后必须走旧流式');
      assert.strictEqual(h.TG.update.state(), 'downloaded', '旧流式完成后进入 downloaded');
    });
  }

  // 3. 后台启动 + running 进度 + success+verified
  {
    const h = harness();
    h.openPanel();
    await h.TG.update.check(false);
    await Promise.resolve();
    check('后台启动与进度查询顺序', function () {
      const bgIdx = h.calls.indexOf('/api/app/download-bg');
      const stIdx = h.calls.findIndex(function (c) { return c.indexOf('/api/app/download-status?id=123') === 0; });
      assert(bgIdx >= 0 && stIdx > bgIdx, '应先 download-bg 再 download-status?id=123');
      assert(h.calls.indexOf('/api/app/save-apk') < 0, '后台路径不得 fetch save-apk');
      assert.strictEqual(h.TG.update.state(), 'downloading');
    });
    check('running 进度 42% 直改 DOM', function () {
      assert(h.barText.textContent.indexOf('42%') >= 0, 'bar 文案应含 42%，实际=' + h.barText.textContent);
    });
    h.state.bgStatus = { ok: true, status: 200, data: {
      ok: true, state: 'success', progress: 100, bytes: 1000, total: 1000,
      reason: '', name: 'talkghost-3.3.9.apk', verified: true,
    } };
    await h.TG.update.refresh();
    check('success+verified → downloaded', function () {
      assert.strictEqual(h.TG.update.state(), 'downloaded');
      assert.strictEqual(h.intervals.size, 0, '终态不得残留轮询');
    });
  }

  // 4. success 但 verified=false → failed（系统成功 ≠ 可安装）
  {
    const h = harness();
    h.openPanel();
    await h.TG.update.check(false);
    h.state.bgStatus = { ok: true, status: 200, data: {
      ok: true, state: 'success', progress: 100, bytes: 1000, total: 1000, verified: false,
    } };
    await h.TG.update.refresh();
    check('success 未过校验 → failed', function () {
      assert.strictEqual(h.TG.update.state(), 'failed');
      assert(h.intervals.size === 0);
    });
  }

  // 5. failed 带 reason；missing 只提示不自动重下
  {
    const h = harness();
    h.openPanel();
    await h.TG.update.check(false);
    h.state.bgStatus = { ok: true, status: 200, data: {
      ok: true, state: 'failed', progress: -1, reason: 'HTTP 404', verified: false,
    } };
    await h.TG.update.refresh();
    check('failed 显示原因且停轮询', function () {
      assert.strictEqual(h.TG.update.state(), 'failed');
      assert.strictEqual(h.intervals.size, 0);
    });

    const h2 = harness();
    h2.openPanel();
    await h2.TG.update.check(false);
    const before = h2.calls.length;
    h2.state.bgStatus = { ok: true, status: 200, data: { ok: false, state: 'missing', message: '记录已丢失，请重新下载' } };
    await h2.TG.update.refresh();
    check('missing 只提示不自动重下', function () {
      assert.strictEqual(h2.TG.update.state(), 'downloading', 'phase 不变');
      assert(h2.toasts.some(function (t) { return t.indexOf('记录已丢失') >= 0; }), '应提示记录丢失');
      assert.strictEqual(h2.calls.length, before + 1, '不得额外触发 download-bg 死循环');
    });
  }

  // 6. 轮询三条件：面板未开也轮询；隐藏停表；回前台恢复；终态停表
  {
    const h = harness();
    h.TG.update.init();                       // visibilitychange 在 init() 注册
    await h.TG.update.check(false);           // 面板未打开
    check('面板未打开但 App 可见时仍轮询细条（进度可见性修复）', function () {
      assert.strictEqual(h.intervals.size, 1, '可见 + downloading + bgMode 即应启动轮询');
      assert.strictEqual([...h.intervals.values()][0].ms, 3000);
    });

    h.openPanel();
    h.handlers['update-open']();
    await Promise.resolve();
    check('打开面板后每 3s 轮询', function () {
      assert.strictEqual(h.intervals.size, 1);
      assert.strictEqual([...h.intervals.values()][0].ms, 3000);
    });

    h.setHidden(true);
    check('切后台立即停表', function () { assert.strictEqual(h.intervals.size, 0); });

    h.setHidden(false);
    await Promise.resolve();
    check('回前台恢复轮询', function () { assert.strictEqual(h.intervals.size, 1); });

    h.state.bgStatus = { ok: true, status: 200, data: {
      ok: true, state: 'success', progress: 100, total: 1000, verified: true,
    } };
    await h.TG.update.refresh();
    check('终态停表', function () { assert.strictEqual(h.intervals.size, 0); });
  }

  // 7. 「换线路重试」必须显式带 retry=1，普通重复点击不得带
  {
    const h = harness();
    h.openPanel();
    await h.TG.update.check(false);
    assert(h.calls.indexOf('/api/app/download-bg') >= 0);
    h.handlers['update-retry-line']();
    await flush();
    check('换线路重试带 retry=1 且不回退流式', function () {
      assert(h.calls.indexOf('/api/app/download-bg?retry=1') >= 0,
        '重试应带 retry=1，实际 calls=' + JSON.stringify(h.calls));
      assert(h.calls.indexOf('/api/app/save-apk') < 0, '后台路径重试不得 fetch save-apk');
    });
  }

  // 8. ?demo=update 仍走老演示入口，apkUrl 非 http
  {
    const h = harness({ search: '?demo=update&panel=0' });
    h.TG.update.init();
    check('demo 入口不受影响', function () {
      assert.strictEqual(h.TG.update.meta().apkUrl, '/update/app.apk');
      assert(h.calls.indexOf('/api/app/version') < 0, 'demo 不走版本请求');
    });
  }

  // 9. 分块实现可选诊断字段 threads/mode 被前端忽略，终态照常停表
  {
    const h = harness();
    h.openPanel();
    h.state.bgStart.data.threads = 4;
    h.state.bgStart.data.mode = 'chunked';
    h.state.bgStatus.data.threads = 4;
    h.state.bgStatus.data.mode = 'chunked';
    await h.TG.update.check(false);
    await Promise.resolve();
    check('可选 threads/mode 诊断字段不改变既有契约', function () {
      assert.strictEqual(h.TG.update.state(), 'downloading');
      assert(h.barText.textContent.indexOf('42%') >= 0, '诊断字段不得干扰进度显示');
      assert(h.calls.indexOf('/api/app/save-apk') < 0);
    });
    h.state.bgStatus = { ok: true, status: 200, data: {
      ok: true, state: 'success', progress: 100, bytes: 1000, total: 1000,
      verified: true, threads: 1, mode: 'single',
    } };
    await h.TG.update.refresh();
    check('诊断字段下终态仍停表且进入可安装', function () {
      assert.strictEqual(h.TG.update.state(), 'downloaded');
      assert.strictEqual(h.intervals.size, 0);
    });
  }

  // 10. enqueue 抛异常（Router 502 / {ok:false}）→ 前端走 L3 旧 save-apk 流式
  {
    const h = harness();
    h.state.bgStart = { ok: false, status: 502, data: { ok: false, message: '后台下载启动失败：Service 启动失败' } };
    await h.TG.update.check(false);
    await flush();
    check('502 / !ok 回退旧流式（L3 兜底）', function () {
      assert(h.calls.indexOf('/api/app/download-bg') >= 0);
      assert(h.calls.indexOf('/api/app/save-apk') >= 0, 'Router 502 必须回退 save-apk');
      assert.strictEqual(h.TG.update.state(), 'downloaded');
    });
  }

  // 11. 云端应急开关：version.json 显式 bgDownloadEnabled:false → 强制旧流式
  {
    const h = harness({ meta: { bgDownloadEnabled: false } });
    await h.TG.update.check(false);
    await flush();
    check('bgDownloadEnabled:false 时 isBgEligible()=false', function () {
      assert(h.TG.update.meta(), 'meta 应已由 /api/app/version 落到 state.meta');
      assert.strictEqual(h.TG.update.meta().bgDownloadEnabled, false);
      assert.strictEqual(h.TG.update.isBgEligible(), false);
    });
    check('应急开关 false：download() 走 save-apk 且不请求 download-bg', function () {
      assert(h.calls.indexOf('/api/app/save-apk') >= 0, '应走旧流式 save-apk');
      assert(h.calls.indexOf('/api/app/download-bg') < 0, '不得触发后台下载路由');
      assert.strictEqual(h.TG.update.state(), 'downloaded');
    });
  }

  // 12. 缺省 / true 行为完全不变，仍走后台下载
  {
    const cases = [
      { meta: { bgDownloadEnabled: true }, label: 'true' },
      { meta: {}, label: '缺省' },
      { meta: { bgDownloadEnabled: 1 }, label: '非布尔值' },
    ];
    const loaded = [];
    for (const item of cases) {
      const h = harness({ meta: item.meta });
      await h.TG.update.check(false);
      loaded.push({ label: item.label, h: h });
    }
    check('开关只认显式 false（true / 缺省 / 非布尔值均保持后台下载）', function () {
      for (const item of loaded) {
        assert.strictEqual(item.h.TG.update.isBgEligible(), true, item.label + ' 应保持后台下载资格');
        assert(item.h.calls.indexOf('/api/app/download-bg') >= 0, item.label + ' 应请求 download-bg');
        assert(item.h.calls.indexOf('/api/app/save-apk') < 0, item.label + ' 不得回退 save-apk');
      }
    });
  }

  // 13. GitHub 主源失败 → 自动切 COS 兜底一次，兜底成功后进入可安装
  {
    const h = harness({ meta: {
      apkUrl: 'https://github.com/willowgslf-lgtm/talkghost/releases/latest/download/app-release.apk',
      fallbackApkUrl: 'https://cos.example/app-3.4.7.bin',
    } });
    h.openPanel();
    let n = 0;
    h.state.bgStatus = function () {
      n += 1;
      if (n === 1) {
        return { ok: true, status: 200, data: {
          ok: true, state: 'failed', reason: 'HTTP 502', canFallback: true,
        } };
      }
      return { ok: true, status: 200, data: {
        ok: true, state: 'success', progress: 100, bytes: 1000, total: 1000, verified: true,
      } };
    };
    await h.TG.update.check(false);
    await flush();
    check('GitHub 失败自动切 COS 一次（?retry=2）', function () {
      const retries = h.calls.filter(function (c) { return c === '/api/app/download-bg?retry=2'; });
      assert.strictEqual(retries.length, 1, '应且仅应触发一次兜底重试');
    });
    check('兜底成功后进入可安装终态', function () {
      assert.strictEqual(h.TG.update.state(), 'downloaded');
      assert.strictEqual(h.intervals.size, 0, '终态必须停表');
    });
  }

  // 14. 兜底也失败 → 不再切第二次（无循环），停在 failed
  {
    const h = harness({ meta: {
      apkUrl: 'https://github.com/willowgslf-lgtm/talkghost/releases/latest/download/app-release.apk',
      fallbackApkUrl: 'https://cos.example/app-3.4.7.bin',
    } });
    h.openPanel();
    h.state.bgStatus = { ok: true, status: 200, data: {
      ok: true, state: 'failed', reason: 'HTTP 502', canFallback: true,
    } };
    await h.TG.update.check(false);
    await flush();
    check('兜底失败后不循环重试（仅一次 ?retry=2）', function () {
      const retries = h.calls.filter(function (c) { return c === '/api/app/download-bg?retry=2'; });
      assert.strictEqual(retries.length, 1, '兜底再失败不得触发第二次');
      assert.strictEqual(h.TG.update.state(), 'failed');
    });
  }

  // 15. 无故障时绝不走 COS（默认路径观测）
  {
    const h = harness({ meta: {
      apkUrl: 'https://github.com/willowgslf-lgtm/talkghost/releases/latest/download/app-release.apk',
      fallbackApkUrl: 'https://cos.example/app-3.4.7.bin',
    } });
    h.openPanel();
    await h.TG.update.check(false);
    await flush();
    check('无故障时默认路径不触发 COS 兜底', function () {
      assert(h.calls.indexOf('/api/app/download-bg') >= 0, '应走默认 GitHub 后台下载');
      assert.strictEqual(h.calls.indexOf('/api/app/download-bg?retry=2'), -1, '不得触发 COS 兜底');
      assert.strictEqual(h.TG.update.state(), 'downloading');
    });
  }

  console.log('\nIS_PASS: ' + (process.exitCode ? 'NO' : 'YES') +
    '（' + results.filter(function (r) { return r.indexOf('PASS') === 0; }).length + '/' + results.length + '）');
}

main().catch(function (err) {
  console.error('契约测试异常：' + (err && err.stack || err));
  process.exitCode = 1;
});
