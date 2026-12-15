#!/usr/bin/env node
/**
 * features1_addon_gate_check.js — 拓展包开关专项验证（T00，零依赖）。
 *
 * 断言（默认 / 关闭态）：
 *   ① 6 个新模块入口全部不渲染（宫格 / 设置 / 签到 / 作者卡 / 搜索 / 收藏 / 关于）
 *   ② 关闭态不发任何 18 个拓展端点请求
 *   ③ 搜索走本地过滤，不发 wp/v2/search / wp/v2/users
 *   ④ 站点收藏 Tab 仍是 3.3.9 原空壳（脏缓存也不显示、无同步条）
 *   ⑤ 打开发生后重启仍保持、关闭后消失；关闭瞬间拓展页回落 discover
 *   ⑥ localStorage 写失败降级不崩（内存生效 + toast）
 *
 * 用法：node tests/features1_addon_gate_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
let fail = 0;
const failures = [];
const storage = Object.create(null);
const endpoints = [];
const toasts = [];
const uiHandlers = Object.create(null);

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

function makeStorage(failWrite) {
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
    setItem: function (k, v) {
      if (failWrite && failWrite()) throw new Error('QuotaExceededError');
      storage[k] = String(v);
    },
    removeItem: function (k) { delete storage[k]; },
    key: function (i) { return Object.keys(storage)[i] || null; },
    get length() { return Object.keys(storage).length; }
  };
}

function makeSandbox(opts) {
  const o = opts || {};
  const box = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout,
    Promise: Promise, Date: Date, Map: Map, Math: Math, JSON: JSON, RegExp: RegExp,
    Number: Number, String: String, Array: Array, Object: Object, URL: URL,
    URLSearchParams: URLSearchParams, isFinite: isFinite, parseInt: parseInt,
    navigator: { onLine: true },
    fetch: function () { return Promise.resolve({ status: 0, ok: false, text: function () { return Promise.resolve(''); } }); }
  };
  box.window = box;
  box.addEventListener = function () {};
  box.removeEventListener = function () {};
  box.history = { pushState: function () {}, back: function () {}, state: null };
  box.requestAnimationFrame = function (fn) { return setTimeout(fn, 0); };
  box.window.location = { search: o.search || '' };
  box.window.localStorage = makeStorage(o.failWrite);
  box.document = {
    readyState: o.readyState || 'complete',
    documentElement: {
      style: { setProperty: function () {}, removeProperty: function () {} }
    },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    getElementById: function (id) {
      if (!/^screen-/.test(String(id))) return null;
      return { id: id, innerHTML: '', querySelector: function () { return null; } };
    },
    createElement: function () { return { innerHTML: '', firstElementChild: null }; },
    addEventListener: function () {}
  };
  box.TG = {};
  vm.createContext(box);
  box.TG.ui = {
    on: function (name, fn) { uiHandlers[name] = fn; },
    layer: function () { return null; },
    empty: function (x) { return '<empty>' + (x && x.title ? x.title : '') + '</empty>'; },
    avatar: function (n) { return '<avatar>' + n + '</avatar>'; },
    row: {
      c: function (item) { return '<row>' + String(item && item.title) + '</row>'; },
      t: function (label) { return '<rowt>' + label + '</rowt>'; }
    },
    mark: function (s) { return String(s); },
    stack: { top: function () { return null; }, push: function () {}, pop: function () {} },
    init: function () {}, tabbar: function () {}, topbar: function () {}, setNotice: function () {}
  };
  return box;
}

const tail = '})(window.TG = window.TG || {});';
function load(box, file, exports) {
  let code = fs.readFileSync(path.join(ROOT, file), 'utf8').trimEnd();
  if (!code.endsWith(tail)) throw new Error(file + ' IIFE tail not found');
  if (exports) code = code.slice(0, -tail.length) + '\n' + exports + '\n' + tail;
  vm.runInContext(code, box, { filename: file });
}

/* ================================================================== 启动 */

const box = makeSandbox({ readyState: 'loading' });
['js/core.js', 'js/api.js', 'js/normalize.js',
  'js/gold.js', 'js/notice.js', 'js/sitefav.js', 'js/guishi.js', 'js/follow.js', 'js/search.js']
  .forEach(function (f) { load(box, f); });
load(box, 'js/update.js', 'TG.update.__panelBody = panelBody;');
load(box, 'js/profile.js',
  'TG.profile.__gridHTML = gridHTML; TG.profile.__settingsHTML = settingsHTML;');
load(box, 'js/views.js', 'TG.views.__siteSavedHTML = siteSavedHTML;');
load(box, 'js/reader.js', 'TG.reader.__authorCardHTML = authorCardHTML;');
load(box, 'js/overlays.js', 'TG.overlays.__resultsHTML = resultsHTML;');
load(box, 'app.js');

const TG = box.TG;
TG.toast = function (msg, kind) { toasts.push(String(msg) + (kind ? ':' + kind : '')); };
TG.state.set({ session: { ok: true, user: { id: 1371 } }, prefs: TG.state.get('prefs') || {} });
TG.data = {
  search: function () { return [{ id: '9001', title: '本地搜到的故事', date: '', excerpt: '' }]; },
  byId: function () { return null; },
  savedArticles: function () { return []; },
  savedSummary: function () { return { total: 0, read: 0, pct: 0 }; }
};
TG.views.mount = function () {};
TG.views.update = function () {};
TG.views.isMounted = function () { return false; };
TG.views.remount = function () {};
TG.profile.update = function () {};
TG.profile.mount = function () {};

// 记录所有拓展端点；关闭态下这些函数一个都不应被调用。
TG.api.call = function (endpoint) { endpoints.push('call:' + endpoint); return Promise.resolve({ ok: true, data: {} }); };
TG.api.wp = function (opts) { endpoints.push('wp:' + (opts && opts.path)); return Promise.resolve({ ok: true, data: [] }); };
TG.api.search = function () {
  if (!TG.addon.on()) return Promise.resolve({ ok: false, gated: true, data: {} });
  endpoints.push('api.search');
  return Promise.resolve({ ok: true, data: {} });
};
TG.api.get = function (p) { endpoints.push('get:' + p); return Promise.resolve({ ok: true, data: {} }); };
TG.api.status = function () { return Promise.resolve({ ok: true, data: { ok: true } }); };
TG.api.ttsStatus = function () { return Promise.resolve({ ok: true, data: {} }); };
TG.env.online = function () { return true; };
TG.env.probe = function () { return Promise.resolve({}); };
TG.social = { mission: { refresh: function () { return Promise.resolve({}); }, maybeRefresh: function () { return Promise.resolve({}); } } };
TG.update.check = function () { return Promise.resolve({ ok: true, hasUpdate: false, meta: {} }); };
TG.update.localVersion = TG.update.localVersion || function () { return '3.3.9'; };
// 让 app.boot() 能跑到 bind()（注册 addon watcher）；缺失模块用测试替身补齐。
TG.boot.missing = function () { return []; };
TG.data.sync = function () { return Promise.resolve({ ok: true, count: 0 }); };
TG.app.boot();

/* ------------------------------------------------------- 默认 / 关闭态 */

console.log('\n[A] 默认态 / 关闭态：6 个模块入口全部不渲染');
TG.addon.load();
ok('A1 tg_addon_enabled 缺省（老用户无键）',
  TG.store.get('addon_enabled', 'MISSING') === 'MISSING' && storage.tg_addon_enabled === undefined);
ok('A2 state.addon.enabled === false', TG.state.get('addon.enabled') === false && TG.addon.on() === false);

const panelOff = TG.update.__panelBody();
ok('A3 检查更新面板复选框存在且未勾选',
  panelOff.indexOf('data-action="addon-toggle"') >= 0 &&
  /data-action="addon-toggle"[\s\S]{0,80}(?![^>]*checked)/.test(panelOff) &&
  !/addon-toggle"[^>]*checked/.test(panelOff));

const gridOff = TG.profile.__gridHTML();
ok('A4 我的宫格仅 4 项（无鬼市 / 积分）',
  (gridOff.match(/data-action="feature"/g) || []).length === 4 &&
  gridOff.indexOf('鬼市') < 0 && gridOff.indexOf('积分') < 0,
  (gridOff.match(/data-name="[a-z-]+"/g) || []).join(','));

const settingsOff = TG.profile.__settingsHTML();
ok('A5 设置组无站点公告 / 关注粉丝入口',
  settingsOff.indexOf('站点公告') < 0 && settingsOff.indexOf('关注 / 粉丝') < 0);

const missionSectionOff = '签到区入口由 render() 条件拼接';
const missionSrc = fs.readFileSync(path.join(ROOT, 'js', 'profile.js'), 'utf8');
ok('A6 签到区不再有积分明细列表行（2026-12-15 用户要求移除），宫格入口仍受门控',
  missionSrc.indexOf('积分明细 / 积分榜') < 0 &&
  /name: 'gold'/.test(missionSrc) &&
  /TG\.addon[\s\S]{0,80}on\(\)[\s\S]{0,160}name: 'gold'/.test(missionSrc));

const authorOff = TG.reader.__authorCardHTML({ author_id: '1500', author: '天机子' });
ok('A7 作者卡无关注按钮（仅作者名 + 查看作者）',
  authorOff.indexOf('tg-follow') < 0 && authorOff.indexOf('查看作者') >= 0);

const resultsOff = TG.overlays.__resultsHTML('纸条');
ok('A8 搜索走本地过滤文案，无分组 / 无用户 / 无鬼市',
  resultsOff.indexOf('找到 1 篇 · 关键词') >= 0 &&
  resultsOff.indexOf('本地搜到的故事') >= 0 &&
  resultsOff.indexOf('正在搜索') < 0 && resultsOff.indexOf('tg-searchhit') < 0,
  resultsOff.slice(0, 90));

// 注入脏缓存：关闭态也不能显示、不能出现同步按钮。
TG.store.set('site_saved', [{ id: 999999, title: '脏缓存不应显示' }]);
TG.store.set('site_saved_at', '2026-12-15T10:00:00Z');
const savedOff = TG.views.__siteSavedHTML();
ok('A9 站点收藏 Tab 仍是原空壳（脏缓存不显示、无同步条）',
  savedOff.indexOf('站点里还没有收藏') >= 0 &&
  savedOff.indexOf('脏缓存') < 0 &&
  savedOff.indexOf('同步于') < 0 &&
  savedOff.indexOf('site-saved-sync') < 0,
  savedOff.slice(0, 110));

const aboutSrc = fs.readFileSync(path.join(ROOT, 'js', 'overlays.js'), 'utf8');
ok('A10 「关于」sheet 关闭态无站点正文容器',
  /siteAbout[\s\S]{0,300}TG\.addon/.test(aboutSrc));

console.log('\n[B] 关闭态：18 个拓展端点零命中');
endpoints.length = 0;
Promise.all([
  TG.gold.credit(), TG.gold.list(1), TG.gold.top(),
  TG.notice.announcements(), TG.notice.latest(), TG.notice.aboutPages(),
  TG.sitefav.sync(), TG.guishi.cats(), TG.guishi.index('', 1), TG.guishi.detail('129931'),
  TG.follow.state(['1500']), TG.follow.follow('1500', true),
  TG.follow.followers(), TG.follow.following(),
  TG.search.search('纸条'), TG.search.searchSite('纸条'), TG.search.searchUsers('纸条'),
  TG.api.search('纸条')
]).then(function () {
  const banned = [
    'app/getUserFavorites', 'app/getInfomationIndex', 'app/getInfomationCats',
    'app/getInfomationSingle', 'getUserGoldData', 'getGoldList', 'getGoldTop',
    'app/getAnnouncements', 'getLatestAnnouncement', 'app/getAbout', 'wp/v2/pages',
    'checkFollowByids', 'AuthorFollow', 'getlmyAuthorFollowing', 'getlmyAuthorFollowers',
    'wp/v2/search', 'wp/v2/users'
  ];
  const hit = banned.filter(function (ep) {
    return endpoints.some(function (e) { return e.indexOf(ep) >= 0; });
  });
  ok('B1 拓展端点零请求（含 service + api 双保险）', hit.length === 0 && endpoints.length === 0,
    '实际=' + JSON.stringify(endpoints));
  ok('B2 关闭态搜索不发 wp/v2 请求',
    !endpoints.some(function (e) { return e.indexOf('wp/v2/') >= 0; }));

  // 基础路由：深链 ?tab=guishi 在关闭态回落 discover。
  TG.app.go('guishi');
  ok('B3 关闭态深链 guishi 回落 discover', TG.state.get('tab') === 'discover',
    '实际 tab=' + TG.state.get('tab'));

  /* --------------------------------------------------------- 开关切换 */
  console.log('\n[C] 打开 / 关闭：即时生效 + 重启保持');
  toasts.length = 0;
  const persistOk = TG.addon.set(true);
  ok('C1 勾选持久化到 tg_addon_enabled', persistOk === true &&
    storage.tg_addon_enabled === 'true' && TG.addon.on() === true);
  ok('C2 开启 toast 可见', toasts.some(function (t) { return t.indexOf('拓展功能已开启') >= 0; }));

  const panelOn = TG.update.__panelBody();
  const gridOn = TG.profile.__gridHTML();
  const settingsOn = TG.profile.__settingsHTML();
  const authorOn = TG.reader.__authorCardHTML({ author_id: '1500', author: '天机子' });
  const resultsOn = TG.overlays.__resultsHTML('纸条');
  const savedOn = TG.views.__siteSavedHTML();
  ok('C3 面板复选框变勾选', /addon-toggle"[^>]*checked/.test(panelOn));
  // FEATURES2 主理人拍板：第二梯队任务/文档/问答进宫格，开启态 6→9 格（3×3）。
  // 本断言由「6 项」同步更新为「9 项」，并追加 3 个新入口存在性校验；关闭态 C13 仍严格要求 4 项。
  ok('C4 宫格出现鬼市 + 积分 + 任务/文档/问答（9 项）',
    (gridOn.match(/data-action="feature"/g) || []).length === 9 &&
    gridOn.indexOf('鬼市') >= 0 && gridOn.indexOf('积分') >= 0 &&
    gridOn.indexOf('任务中心') >= 0 && gridOn.indexOf('文档中心') >= 0 &&
    gridOn.indexOf('问答频道') >= 0);
  ok('C5 设置组出现站点公告 / 关注粉丝',
    settingsOn.indexOf('站点公告') >= 0 && settingsOn.indexOf('关注 / 粉丝') >= 0);
  ok('C6 作者卡出现关注按钮', authorOn.indexOf('tg-follow') >= 0);
  ok('C7 搜索进入站点搜索态', resultsOn.indexOf('正在搜索') >= 0);
  ok('C8 站点收藏出现同步条', savedOn.indexOf('site-saved-sync') >= 0);
  ok('C9 开启态深链 guishi 可达', (TG.app.go('guishi'), TG.state.get('tab') === 'guishi'));

  // 模拟重启：全新沙箱读同一份 localStorage。
  const box2 = makeSandbox({});
  ['js/core.js'].forEach(function (f) { load(box2, f); });
  box2.TG.addon.load();
  ok('C10 重开 App 仍保持开启', box2.TG.addon.on() === true &&
    box2.TG.state.get('addon.enabled') === true);

  // 缓存保留不删：开关切换前后 site_saved 原值不变。
  const before = storage.tg_site_saved;
  TG.addon.set(false);
  TG.addon.set(true);
  ok('C11 关闭再开启缓存数据仍在（不丢失）', storage.tg_site_saved === before);

  // 关闭瞬间停在拓展页 → 回落 discover。
  TG.app.go('guishi');
  const tabBefore = TG.state.get('tab');
  TG.addon.set(false);
  ok('C12 关闭瞬间拓展页回落 discover',
    tabBefore === 'guishi' && TG.state.get('tab') === 'discover');
  ok('C13 关闭后宫格恢复 4 项',
    (TG.profile.__gridHTML().match(/data-action="feature"/g) || []).length === 4);

  const box3 = makeSandbox({});
  load(box3, 'js/core.js');
  box3.TG.addon.load();
  ok('C14 关闭后重启仍关闭', box3.TG.addon.on() === false);

  /* --------------------------------------------------------- 降级 */
  console.log('\n[D] localStorage 写失败降级不崩');
  let throws = false;
  const box4 = makeSandbox({ failWrite: function () { return throws; } });
  load(box4, 'js/core.js');
  const t4 = [];
  box4.TG.toast = function (m, k) { t4.push(String(m) + (k ? ':' + k : '')); };
  throws = true;
  let returned = null;
  let crashed = null;
  try { returned = box4.TG.addon.set(true); } catch (err) { crashed = err; }
  ok('D1 写失败不抛异常', crashed === null, crashed && crashed.message);
  ok('D2 写失败返回 false', returned === false);
  ok('D3 内存态即时生效', box4.TG.addon.on() === true);
  ok('D4 toast 告知不可持久化',
    t4.some(function (m) { return m.indexOf('设置未能保存') >= 0; }), t4.join('|'));
  ok('D5 不污染其它 tg_ 键', storage.tg_site_saved === before);

  /* --------------------------------------------------------- 源码门控 */
  console.log('\n[E] 6 个模块源码门控完整性');
  const files = ['js/gold.js', 'js/notice.js', 'js/sitefav.js', 'js/guishi.js', 'js/follow.js', 'js/search.js'];
  files.forEach(function (f) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    ok('E ' + f + ' 有 addon.on() 门控',
      /TG\.addon[\s\S]{0,120}\.on\(\)|function on\(\)[\s\S]{0,120}TG\.addon/.test(src));
  });
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  ok('E app.js boot 在 prefs.load 后、bind 前装载开关',
    appSrc.indexOf('TG.prefs.load();') < appSrc.indexOf('TG.addon.load()') &&
    appSrc.indexOf('TG.addon.load()') < appSrc.indexOf('\n    bind();'));

  console.log('\n[结果] PASS=' + pass + ' FAIL=' + fail);
  if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
  process.exitCode = fail ? 1 : 0;
}).catch(function (err) {
  console.error('开关专项验证异常：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
