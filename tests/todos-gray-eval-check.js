#!/usr/bin/env node
/**
 * todos-gray-eval-check.js — TODOS T01/T03/T04 灰度专项自检（零依赖）。
 *
 * 用 Node vm 载入真实 js/core.js，断言：
 *   ① deviceId：两机不同 / 同机稳定 / 重启(共享 localStorage)稳定 / 清站点数据后变化
 *   ② gray.eval 纯函数：白名单 / 黑名单优先 / 版本区间 / default 优先级 / schema 坏 / debug 强开
 *   ③ gray.load 软失败：代理信封 / 失败默认全关 / 30min 内上次好值回落
 *   ④ gate.on = gray.isOn && (!requiresAddon || addon.on)；三层门控常量与 snapshot 无凭证
 *
 * 用法：node tests/todos-gray-eval-check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'js', 'core.js');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('  PASS ' + name + (detail ? ' — ' + detail : ''));
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

function makeStorage(shared) {
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(shared, k) ? shared[k] : null; },
    setItem: function (k, v) { shared[k] = String(v); },
    removeItem: function (k) { delete shared[k]; },
    key: function (i) { return Object.keys(shared)[i] || null; },
    get length() { return Object.keys(shared).length; }
  };
}

/** 全局序号：模拟不同设备必须拿到不同 UUID（每个沙箱的限制器不能各自从 0 开始）。 */
let uuidSeq = 0;

/** 构造沙箱并载入真实 core.js；shared 为跨「重启」共享的 localStorage 后端。 */
function makeSandbox(shared, search) {
  const box = {
    console: console, Promise: Promise, Date: Date, Map: Map, Set: Set,
    Math: Math, JSON: JSON, RegExp: RegExp, Number: Number, String: String,
    Array: Array, Object: Object, URL: URL, URLSearchParams: URLSearchParams,
    isFinite: isFinite, isNaN: isNaN, parseInt: parseInt, parseFloat: parseFloat,
    setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate,
    navigator: { onLine: true },
    fetch: function () { return Promise.resolve({ ok: false, status: 0, text: function () { return Promise.resolve(''); } }); },
    crypto: {
      randomUUID: function () {
        uuidSeq += 1;
        return '11111111-2222-4ccc-8ddd-' + String(uuidSeq).padStart(12, '0');
      }
    },
    matchMedia: function () { return { matches: false, addListener: function () {}, removeListener: function () {} }; }
  };
  box.window = box;
  box.location = { search: search || '' };
  box.localStorage = makeStorage(shared);
  box.document = {
    readyState: 'complete',
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    getElementById: function () { return null; },
    createElement: function () { return { style: {}, classList: { add: function () {}, remove: function () {} } }; },
    addEventListener: function () {},
    documentElement: { style: { setProperty: function () {}, removeProperty: function () {} } }
  };
  box.addEventListener = function () {};
  box.removeEventListener = function () {};
  box.history = { pushState: function () {}, back: function () {}, state: null };
  box.requestAnimationFrame = function (fn) { return setTimeout(fn, 0); };
  box.TG = {};
  vm.createContext(box);
  vm.runInContext(fs.readFileSync(CORE, 'utf8'), box, { filename: CORE });
  box.TG.toast = function () {};
  return box;
}

const BASE_RULE = {
  enabled: true,
  deviceWhitelist: [],
  deviceBlacklist: [],
  versionCodeRange: null,
  versionRange: null,
  requiresAddon: false,
  default: false
};

function makeCfg(rulePatch, topPatch) {
  const rule = Object.assign({}, BASE_RULE, rulePatch || {});
  return Object.assign({
    schema: 1,
    enabled: true,
    globalDefault: false,
    features: { grayLab: rule }
  }, topPatch || {});
}

function settle() {
  let p = Promise.resolve();
  for (let i = 0; i < 20; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

(async function main() {
  console.log('=== TODOS 灰度专项自检 ========');

  /* ① deviceId ---------------------------------------------------------- */
  console.log('[1] deviceId 生成 / 持久化边界');
  const storeA = {};
  const A = makeSandbox(storeA);
  const devA = A.TG.device.id();
  ok('同机多次 id() 一致', A.TG.device.id() === devA, devA);
  ok('UUID v4 形态', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(devA), devA);
  ok('落盘 localStorage(tg_device_id)', Object.prototype.hasOwnProperty.call(storeA, 'tg_device_id'));
  const B = makeSandbox({});
  ok('两机 deviceId 不同', B.TG.device.id() !== devA, B.TG.device.id());
  const A2 = makeSandbox(storeA); // 模拟重启：共享 localStorage 后端
  ok('重启后 deviceId 稳定', A2.TG.device.id() === devA);
  delete storeA['tg_device_id'];   // 模拟「清除站点数据」（等同重装）
  A2.TG.device.resetForDebug();
  ok('清站点数据后变化（视为新终端）', A2.TG.device.id() !== devA, A2.TG.device.id());

  /* ② grayEval 纯函数 ---------------------------------------------------- */
  console.log('[2] grayEval 判定规则（纯函数）');
  const TG = A.TG;
  const ctxHit = { deviceId: devA, versionCode: 30406, version: '3.4.6' };
  const ctxMiss = { deviceId: 'device-B', versionCode: 30309, version: '3.3.9' };

  ok('schema!==1 → 全关', TG.gray.eval(Object.assign(makeCfg(), { schema: 2 }), ctxHit, 'grayLab') === false);
  ok('enabled!==true → 全关', TG.gray.eval(Object.assign(makeCfg(), { enabled: false }), ctxHit, 'grayLab') === false);
  ok('features 非对象 → 全关', TG.gray.eval(Object.assign(makeCfg(), { features: null }), ctxHit, 'grayLab') === false);
  ok('白名单命中 → 开', TG.gray.eval(makeCfg({ deviceWhitelist: [devA] }), ctxHit, 'grayLab') === true);
  ok('非白名单 + default=false → 关', TG.gray.eval(makeCfg({ deviceWhitelist: [devA] }), ctxMiss, 'grayLab') === false);
  ok('黑名单优先（白名单也命中）', TG.gray.eval(
    makeCfg({ deviceWhitelist: [devA], deviceBlacklist: [devA] }), ctxHit, 'grayLab') === false);
  ok('versionCode 区间内 → 开', TG.gray.eval(
    makeCfg({ versionCodeRange: { min: 30400, max: 30410 } }), ctxMiss /* code=30309 */, 'grayLab') === false &&
    TG.gray.eval(makeCfg({ versionCodeRange: { min: 30400, max: 30410 } }),
      { deviceId: 'B', versionCode: 30406, version: '3.4.6' }, 'grayLab') === true);
  ok('versionCode 区间外 → 关', TG.gray.eval(
    makeCfg({ versionCodeRange: { min: 30500, max: 30600 } }), ctxHit, 'grayLab') === false);
  ok('versionRange 备用维度命中', TG.gray.eval(
    makeCfg({ versionRange: { min: '3.4.0', max: '3.4.9' } }),
      { deviceId: 'B', versionCode: 0, version: '3.4.6' }, 'grayLab') === true);
  ok('feature.default 优先于 globalDefault', TG.gray.eval(
    makeCfg({ deviceWhitelist: [], default: false }, { globalDefault: true }), ctxMiss, 'grayLab') === false);
  ok('globalDefault 兜底命中', TG.gray.eval(
    makeCfg({ default: undefined }, { globalDefault: true }), ctxMiss, 'grayLab') === true);
  ok('debug 强开（配置缺失也生效）', TG.gray.eval(null, { debug: true }, 'grayLab') === true);
  ok('未知功能名 → 关', TG.gray.eval(makeCfg({ deviceWhitelist: [devA] }), ctxHit, 'unknown') === false);

  /* ③ gray.load 软失败 --------------------------------------------------- */
  console.log('[3] gray.load 下发链路与失败降级');
  const calls = [];
  const remoteCfg = makeCfg({ deviceWhitelist: [devA], requiresAddon: false });
  TG.api = { get: function (p) {
    calls.push(p);
    return Promise.resolve({ ok: true, status: 200, data: { ok: true, data: remoteCfg, source: 'remote', fetchedAt: 1 } });
  } };
  await TG.gray.load();
  await settle();
  ok('GET /api/app/features', calls[0] === '/api/app/features');
  ok('代理信封 data.cfg 落地', TG.state.get('gray.cfg') !== null);
  ok('source=remote', TG.state.get('gray.source') === 'remote');
  ok('isOn 命中（白名单设备）', TG.gray.isOn('grayLab') === true);

  TG.api.get = function () { return Promise.resolve({ ok: false, status: 0, data: null }); };
  await TG.gray.load();
  await settle();
  ok('拉取失败 → 30min 内上次好值', TG.state.get('gray.cfg') !== null && TG.state.get('gray.source') === 'cache');

  delete storeA['tg_gray_config'];
  const C = makeSandbox(storeA);
  C.TG.api = { get: function () { return Promise.resolve({ ok: false, status: 0, data: null }); } };
  await C.TG.gray.load();
  await settle();
  ok('无缓存 + 拉取失败 → 默认全关', C.TG.state.get('gray.cfg') === null && C.TG.gray.isOn('grayLab') === false);

  /* ④ gate 叠加 + 观测 --------------------------------------------------- */
  console.log('[4] TG.gate 叠加语义 + 诊断观测');
  TG.state.set({ gray: { cfg: makeCfg({ deviceWhitelist: [devA], requiresAddon: false }), at: Date.now(), source: 'remote' } });
  TG.addon.set(false, { silent: true });
  ok('requiresAddon=false：addon 关仍可见', TG.gate.on('grayLab') === true);
  TG.state.set({ gray: { cfg: makeCfg({ deviceWhitelist: [devA], requiresAddon: true }), at: Date.now(), source: 'remote' } });
  ok('requiresAddon=true + addon 关 → 不可见', TG.gate.on('grayLab') === false);
  TG.addon.set(true, { silent: true });
  ok('requiresAddon=true + addon 开 → 可见', TG.gate.on('grayLab') === true);
  ok('GATED_ROUTES 含 grayLab', TG.gate.GATED_ROUTES.indexOf('grayLab') >= 0);
  ok('routeFlag 映射正确', TG.gate.routeFlag('grayLab') === 'grayLab' && TG.gate.routeFlag('discover') === '');
  const snap = TG.gray.snapshot();
  ok('snapshot 含 deviceId/flags/source', !!snap.deviceId && typeof snap.flags === 'object' && Object.prototype.hasOwnProperty.call(snap, 'source'));
  ok('snapshot 无凭证字段', !/token|password|cookie|secret|authorization/i.test(JSON.stringify(snap)));

  /* ⑤ 调试深链 ----------------------------------------------------------- */
  console.log('[5] R-G13 调试强开（仅内存）');
  const D = makeSandbox({}, '?gray=1');
  ok('?gray=1 无配置也强开', D.TG.gray.isOn('grayLab') === true);
  const E = makeSandbox({}, '?grayFeature=other');
  ok('?grayFeature=other 不开 grayLab', E.TG.gray.isOn('grayLab') === false);
  ok('?grayFeature=other 开 other', E.TG.gray.isOn('other') === true);

  console.log('\n=== 结果：PASS ' + pass + ' / FAIL ' + fail + ' ===');
  if (fail) {
    failures.forEach(function (f) { console.log('  - ' + f); });
    process.exitCode = 1;
  }
})().catch(function (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
