#!/usr/bin/env node
/**
 * 后台下载「进度可见性」修复验证 harness。
 *
 * 用最小 TG/document 假环境分别加载「修复前 HEAD」与「修复后工作树」的 js/update.js，
 * 差分证明：total=0 时恒 0% 死条 → 已下载字节递增 + indeterminate 动画；
 * 并覆盖确定百分比、面板未开轮询、切后台停表、终态、拓展包零请求与换线路重试。
 *
 * 运行：node tests/bg_progress_visibility_check.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NEW_SOURCE = fs.readFileSync(path.join(ROOT, 'js', 'update.js'), 'utf8');
let OLD_SOURCE = NEW_SOURCE;
let hasOld = false;
try {
  OLD_SOURCE = execFileSync('git', ['show', 'HEAD:js/update.js'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  hasOld = OLD_SOURCE !== NEW_SOURCE;
} catch (err) {
  hasOld = false; // 非 git 环境：跳过差分，仅验证修复后行为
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

function fmtSizeMock(n) {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}

/** 构造最小 DOM/TG 环境；source 可为修复前或修复后的 update.js。 */
function harness(source, options) {
  const opts = options || {};
  const calls = [];
  const toasts = [];
  const handlers = {};
  const listeners = {};
  const intervals = new Map();
  let intervalId = 0;
  let panelOpen = !!opts.panelOpen;

  const meta = Object.assign({
    version: '3.4.1', versionCode: 30401, releasedAt: '2026-12-15',
    size: 19500000, apkUrl: 'https://example.com/app.apk', force: false, changelog: [],
  }, opts.meta || {});

  const statusState = {
    bgStart: {
      ok: true, status: 200, data: {
        ok: true, downloadId: 123, name: 'talkghost-3.4.1.apk',
        size: 19500000, cached: false, reused: false, source: meta.apkUrl,
      },
    },
    bgStatus: {
      ok: true, status: 200, data: {
        ok: true, state: 'running', progress: -1, bytes: 0, total: 0,
        reason: '', name: 'talkghost-3.4.1.apk', verified: false,
      },
    },
  };

  // 顶部细条 DOM：mini 元素仅在 showBar 写入对应 innerHTML 后才可见（与真实 DOM 一致）。
  const barText = { textContent: '' };
  const mini = { className: '', style: {} };
  const miniBar = { style: {} };
  const barEl = {
    hidden: true, innerHTML: '', className: '',
    querySelector: function (sel) {
      if (sel === '.tg-updbar__text') return barText;
      if (sel === '.tg-updbar__mini') {
        return this.innerHTML.indexOf('tg-updbar__mini') >= 0 ? mini : null;
      }
      return null;
    },
  };

  // 面板 DOM。
  const panelBar = { style: {}, className: '' };
  const panelContainer = { className: '' };
  const panelHint = { textContent: '' };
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
      if (id === 'tg-upd-bar') return panelOpen ? panelBar : null;
      if (id === 'tg-upd-hint-text') return panelOpen ? panelHint : null;
      if (id === 'tg-upd-progress') {
        return panelOpen && sheetBody.innerHTML.indexOf('tg-upd-progress') >= 0 ? panelContainer : null;
      }
      if (id === 'tg-updbar-bar') {
        return barEl.innerHTML.indexOf('tg-updbar-bar') >= 0 ? miniBar : null;
      }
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
    setTimeout: function () { return 0; },
    clearTimeout: function () {},
    setInterval: function (fn, ms) {
      intervalId += 1;
      intervals.set(intervalId, { fn: fn, ms: ms });
      return intervalId;
    },
    clearInterval: function (id) { intervals.delete(id); },
    document: doc,
    navigator: {},
    fetch: function () {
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
  sandbox.window.location = { search: '' };
  sandbox.window.TGNative = null;
  sandbox.TG = {
    util: {
      esc: function (s) { return String(s); },
      icon: function () { return ''; },
      num: function (v) { const n = Number(v); return isFinite(n) ? n : null; },
      fmtSize: fmtSizeMock,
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
      get: function (p) {
        calls.push(p);
        if (p === '/api/app/version') return Promise.resolve({ ok: true, status: 200, data: meta });
        if (p === '/api/app/download-bg' || p === '/api/app/download-bg?retry=1') {
          return Promise.resolve(statusState.bgStart);
        }
        if (p.indexOf('/api/app/download-status') === 0) return Promise.resolve(statusState.bgStatus);
        return Promise.resolve({ ok: true, status: 200, data: { ok: true } });
      },
    },
    toast: function (m) { toasts.push(String(m)); },
    bus: { emit: function () {} },
    addon: {
      on: function () { return !!opts.addonOn; },
      toggle: function () {},
    },
    state: { sub: function () {} },
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'update.js' });

  return {
    TG: sandbox.TG,
    calls: calls,
    toasts: toasts,
    handlers: handlers,
    listeners: listeners,
    intervals: intervals,
    statusState: statusState,
    setStatus: function (d) {
      statusState.bgStatus = {
        ok: true, status: 200, data: Object.assign({
          ok: true, state: 'running', progress: -1, bytes: 0, total: 0,
          reason: '', name: 'talkghost-3.4.1.apk', verified: false,
        }, d),
      };
    },
    setHidden: function (hidden) {
      doc.hidden = hidden;
      doc.visibilityState = hidden ? 'hidden' : 'visible';
      if (listeners.visibilitychange) listeners.visibilitychange();
    },
    openPanel: function () {
      if (handlers['update-open']) handlers['update-open']();
    },
    closePanel: function () {
      if (handlers['update-later']) handlers['update-later']();
    },
    tick: function () {
      const it = intervals.values().next().value;
      if (it) it.fn();
    },
    snap: function () {
      return {
        bar: barText.textContent,
        barClass: barEl.className,
        miniClass: mini.className,
        miniWidth: miniBar.style.width,
        panelHint: panelHint.textContent,
        panelWidth: panelBar.style.width,
        panelBarClass: panelBar.className,
        panelContainerClass: panelContainer.className,
        panelHtml: sheetBody.innerHTML,
        intervals: intervals.size,
        calls: calls.length,
      };
    },
  };
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const MB = 1048576;

/** 场景 A：total=0 + bytes 递增，打印修复前后逐拍差分。 */
async function runScenarioA(source, label, steps) {
  const h = harness(source, { panelOpen: true });
  await h.TG.update.check(false);
  await flush();
  const rows = [];
  for (let i = 0; i < steps.length; i += 1) {
    h.setStatus({ state: 'running', progress: -1, bytes: steps[i], total: 0 });
    await h.TG.update.refresh();
    rows.push(h.snap());
  }
  console.log('[' + label + ']');
  rows.forEach(function (r, i) {
    console.log('  step' + i + ' bytes=' + String(steps[i]).padStart(9) +
      ' | 细条="' + r.bar + '"' +
      ' | 面板="' + r.panelHint + '"' +
      ' | 面板条width=' + JSON.stringify(r.panelWidth) +
      ' | 面板容器ind=' + (r.panelContainerClass.indexOf('is-indeterminate') >= 0) +
      ' | mini ind=' + (r.miniClass.indexOf('is-indeterminate') >= 0) +
      ' | barCls="' + r.barClass + '"');
  });
  return rows;
}

async function main() {
  console.log('===== 后台下载进度可见性验证（HEAD=' + (hasOld ? '修复前可取' : '无差分') + '） =====\n');

  /* ---------- 场景 A：total=0 + bytes 连续增长 ---------- */
  console.log('--- 场景A：后端 running + total=0 + bytes 连续增长 ---');
  const steps = [0, 5 * MB, 12 * MB];
  const oldRows = hasOld ? await runScenarioA(OLD_SOURCE, '修复前 HEAD', steps) : [];
  const newRows = await runScenarioA(NEW_SOURCE, '修复后 工作树', steps);

  check('A1 差分：修复前字节文案恒定 / 无动画 / 死 0%', function () {
    if (!hasOld) return;
    assert.strictEqual(oldRows[0].bar, oldRows[2].bar, '修复前细条文案不随 bytes 变化');
    assert(oldRows.every(function (r) { return r.bar.indexOf('已下载') < 0; }));
    assert.strictEqual(oldRows[2].panelWidth, '0%', '修复前面板条恒 0%');
    assert(oldRows.every(function (r) { return r.panelContainerClass.indexOf('is-indeterminate') < 0; }));
    assert(oldRows.every(function (r) { return r.miniClass.indexOf('is-indeterminate') < 0; }));
  });
  check('A2 修复后字节数递增 + indeterminate 动画生效（非恒 0%）', function () {
    assert(newRows[1].bar.indexOf('已下载 5.0 MB') >= 0, 'step1 应显示 5.0 MB，实际=' + newRows[1].bar);
    assert(newRows[2].bar.indexOf('已下载 12.0 MB') >= 0, 'step2 应显示 12.0 MB，实际=' + newRows[2].bar);
    assert.notStrictEqual(newRows[1].bar, newRows[2].bar, '细条文案应随时间变化');
    assert(newRows[1].panelHint.indexOf('已下载 5.0 MB') >= 0);
    assert(newRows[2].panelHint.indexOf('已下载 12.0 MB') >= 0);
    assert(newRows.every(function (r) { return r.panelContainerClass.indexOf('is-indeterminate') >= 0; }));
    assert(newRows.every(function (r) { return r.miniClass.indexOf('is-indeterminate') >= 0; }));
    assert(newRows.every(function (r) { return r.barClass.indexOf('is-downloading') >= 0; }));
    assert.strictEqual(newRows[2].panelWidth, '', '不再写死 0%');
  });

  /* ---------- 场景 B：total>0 + progress 递增 ---------- */
  console.log('\n--- 场景B：后端 running + total>0 + progress 递增 ---');
  const hB = harness(NEW_SOURCE, { panelOpen: true });
  await hB.TG.update.check(false);
  await flush();
  const bSteps = [10, 45, 80];
  const bRows = [];
  for (let i = 0; i < bSteps.length; i += 1) {
    hB.setStatus({ state: 'running', progress: bSteps[i], total: 1000, bytes: 10 * bSteps[i] });
    await hB.TG.update.refresh();
    bRows.push(hB.snap());
  }
  bRows.forEach(function (r, i) {
    console.log('  step' + i + ' progress=' + bSteps[i] + '%' +
      ' | 面板条width=' + JSON.stringify(r.panelWidth) +
      ' | 细条="' + r.bar + '"' +
      ' | 面板="' + r.panelHint + '"' +
      ' | ind=' + (r.panelContainerClass.indexOf('is-indeterminate') >= 0));
  });
  check('B 确定百分比条正常增长且无 indeterminate', function () {
    assert.strictEqual(bRows[0].panelWidth, '10%');
    assert.strictEqual(bRows[1].panelWidth, '45%');
    assert.strictEqual(bRows[2].panelWidth, '80%');
    assert(bRows[2].bar.indexOf('80%') >= 0, '细条应含 80%，实际=' + bRows[2].bar);
    assert(bRows[2].panelHint.indexOf('80%') >= 0);
    assert(bRows.every(function (r) { return r.panelContainerClass.indexOf('is-indeterminate') < 0; }));
    assert(bRows.every(function (r) { return r.miniClass.indexOf('is-indeterminate') < 0; }));
  });

  /* ---------- 场景 C：面板未开轮询 / 切后台停表 ---------- */
  console.log('\n--- 场景C：面板未打开但 App 可见时的轮询 ---');
  const hC = harness(NEW_SOURCE);
  hC.TG.update.init();
  await hC.TG.update.check(false);
  await flush();
  console.log('  修复后 面板未打开 + 可见 → intervals=' + hC.snap().intervals);
  check('C1 面板未开但可见时启动轮询', function () {
    assert.strictEqual(hC.snap().intervals, 1);
    assert.strictEqual([...hC.intervals.values()][0].ms, 3000);
  });

  hC.setStatus({ state: 'running', progress: -1, bytes: 20 * MB, total: 0 });
  const callsBefore = hC.snap().calls;
  hC.tick();
  await flush();
  const afterTick = hC.snap();
  console.log('  tick 一拍 → download-status 请求+' + (afterTick.calls - callsBefore) +
    ' | 细条="' + afterTick.bar + '"');
  check('C2 轮询拍真实刷新细条字节数', function () {
    assert(afterTick.calls > callsBefore, '轮询应发出 download-status 请求');
    assert(afterTick.bar.indexOf('已下载 20.0 MB') >= 0, '细条应刷新字节数，实际=' + afterTick.bar);
  });

  hC.setHidden(true);
  console.log('  切后台 → intervals=' + hC.snap().intervals);
  check('C3 切后台立即停轮询', function () { assert.strictEqual(hC.snap().intervals, 0); });
  hC.setHidden(false);
  await flush();
  console.log('  回前台 → intervals=' + hC.snap().intervals);
  check('C4 回前台恢复轮询', function () { assert.strictEqual(hC.snap().intervals, 1); });

  if (hasOld) {
    const hCOld = harness(OLD_SOURCE);
    await hCOld.TG.update.check(false);
    await flush();
    console.log('  修复前 面板未打开 + 可见 → intervals=' + hCOld.snap().intervals);
    check('C5 差分：修复前面板未开不轮询', function () {
      assert.strictEqual(hCOld.snap().intervals, 0);
    });
  }

  /* ---------- 场景 D：success / failed 终态 ---------- */
  console.log('\n--- 场景D：终态反馈 ---');
  const hD = harness(NEW_SOURCE, { panelOpen: true });
  await hD.TG.update.check(false);
  await flush();
  hD.setStatus({ state: 'success', progress: 100, bytes: 19500000, total: 19500000, verified: true });
  await hD.TG.update.refresh();
  const dOk = hD.snap();
  console.log('  success+verified → 细条="' + dOk.bar + '"' +
    ' | 面板100%条=' + (dOk.panelHtml.indexOf('width:100%') >= 0) +
    ' | 安装按钮=' + (dOk.panelHtml.indexOf('update-install') >= 0) +
    ' | intervals=' + dOk.intervals);
  check('D1 success+verified → 100% + 点安装', function () {
    assert.strictEqual(hD.TG.update.state(), 'downloaded');
    assert(dOk.bar.indexOf('点「安装」') >= 0, '细条应提示点安装，实际=' + dOk.bar);
    assert(dOk.panelHtml.indexOf('width:100%') >= 0, '面板应有 100% 条');
    assert(dOk.panelHtml.indexOf('update-install') >= 0, '面板应有安装按钮');
    assert.strictEqual(dOk.intervals, 0, '终态不得残留轮询');
  });

  const hD2 = harness(NEW_SOURCE, { panelOpen: true });
  await hD2.TG.update.check(false);
  await flush();
  hD2.setStatus({ state: 'failed', progress: -1, reason: 'HTTP 404' });
  await hD2.TG.update.refresh();
  const dFail = hD2.snap();
  console.log('  failed → 细条="' + dFail.bar + '"' +
    ' | 面板含错误=' + (dFail.panelHtml.indexOf('HTTP 404') >= 0) +
    ' | intervals=' + dFail.intervals);
  check('D2 failed → 错误提示且停轮询', function () {
    assert.strictEqual(hD2.TG.update.state(), 'failed');
    assert(dFail.panelHtml.indexOf('is-warn') >= 0);
    assert(dFail.panelHtml.indexOf('HTTP 404') >= 0);
    assert(dFail.bar.indexOf('下载失败') >= 0);
    assert.strictEqual(dFail.intervals, 0);
  });

  /* ---------- 零回归 ---------- */
  console.log('\n--- 零回归：拓展包门控 / 后台主流程 ---');
  const hR = harness(NEW_SOURCE, { addonOn: false });
  await hR.TG.update.check(false);
  await flush();
  hR.openPanel();
  const rSnap = hR.snap();
  const nonUpdateCalls = hR.calls.filter(function (c) { return c.indexOf('/api/app/') !== 0; });
  console.log('  拓展包关闭 → 面板含开关=' + (rSnap.panelHtml.indexOf('addon-toggle') >= 0) +
    ' | 勾选=' + (rSnap.panelHtml.indexOf('checked') >= 0) +
    ' | 非更新请求数=' + nonUpdateCalls.length);
  check('R1 拓展包关闭态零请求', function () {
    assert(rSnap.panelHtml.indexOf('addon-toggle') >= 0, '开关仍须可见');
    assert(rSnap.panelHtml.indexOf('checked') < 0, '关闭态不得勾选');
    assert.strictEqual(nonUpdateCalls.length, 0, '不得请求拓展包内容');
  });

  const hR2 = harness(NEW_SOURCE, { panelOpen: true });
  await hR2.TG.update.check(false);
  await flush();
  const plainCount = hR2.calls.filter(function (c) { return c === '/api/app/download-bg'; }).length;
  hR2.handlers['update-retry-line']();
  await flush();
  console.log('  后台主流程 download-bg 调用=' + plainCount +
    ' | 换线路 retry=1=' + (hR2.calls.indexOf('/api/app/download-bg?retry=1') >= 0));
  check('R2 后台主流程与换线路重试不受影响', function () {
    assert(plainCount >= 1, '普通下载须走 download-bg');
    assert(hR2.calls.indexOf('/api/app/download-bg?retry=1') >= 0, '重试须带 retry=1');
    assert(hR2.calls.indexOf('/api/app/save-apk') < 0, '后台路径不得回退流式');
  });

  console.log('\nIS_PASS: ' + (process.exitCode ? 'NO' : 'YES') +
    '（' + results.filter(function (r) { return r.indexOf('PASS') === 0; }).length + '/' + results.length + '）');
}

main().catch(function (err) {
  console.error('harness 异常：' + (err && err.stack || err));
  process.exitCode = 1;
});
