#!/usr/bin/env node
/**
 * features1_contract_check.js — 第一梯队拓展包 T01–T05 前端契约自检（零依赖）。
 *
 * 在 vm 沙箱里加载真实 core/api/normalize + 6 个新模块，覆盖：
 *   1. 关闭态：所有 service 返回空结果且**零请求**
 *   2. 开启态：归一字段正确（鬼市售卖字段 / 积分 money / 关注 HTML 装饰字段全部不进入数据）
 *   3. 失败降级：读缓存 / 诚实空态，不抛异常
 *   4. 搜索去重（subtype:id）、分组渲染与四类跳转
 *
 * 用法：node tests/features1_contract_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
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

/* ------------------------------------------------------------------ 沙箱 */

const storage = Object.create(null);
const endpoints = [];
const wpCalls = [];
const toasts = [];
const uiHandlers = Object.create(null);

function fakeStorage() {
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
    setItem: function (k, v) { storage[k] = String(v); },
    removeItem: function (k) { delete storage[k]; },
    key: function (i) { return Object.keys(storage)[i] || null; },
    get length() { return Object.keys(storage).length; }
  };
}

const sandbox = {
  console: console,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  Promise: Promise,
  Date: Date,
  Map: Map,
  Math: Math,
  JSON: JSON,
  RegExp: RegExp,
  Number: Number,
  String: String,
  Array: Array,
  Object: Object,
  URL: URL,
  URLSearchParams: URLSearchParams,
  isFinite: isFinite,
  parseInt: parseInt,
  navigator: { onLine: true },
  fetch: function () { return Promise.resolve({ status: 0, ok: false, text: function () { return Promise.resolve(''); } }); }
};
sandbox.window = sandbox;
sandbox.window.localStorage = fakeStorage();
sandbox.window.location = { search: '' };
sandbox.window.navigator = sandbox.navigator;
sandbox.window.URLSearchParams = URLSearchParams;
sandbox.document = {
  readyState: 'complete',
  querySelector: function () { return null; },
  querySelectorAll: function () { return []; },
  getElementById: function (id) {
    if (!/^screen-/.test(String(id))) return null;
    return { id: id, innerHTML: '', querySelector: function () { return null; } };
  },
  createElement: function () { return { innerHTML: '', firstElementChild: null }; },
  addEventListener: function () {}
};
sandbox.TG = {};
vm.createContext(sandbox);

const ui = {
  on: function (name, fn) { uiHandlers[name] = fn; },
  layer: function () { return null; },
  empty: function (o) { return '<empty>' + (o && o.title ? o.title : '') + '</empty>'; },
  avatar: function (n) { return '<avatar>' + n + '</avatar>'; },
  row: {
    c: function (item) { return '<row>' + JSON.stringify(item) + '</row>'; },
    t: function (label) { return '<rowt>' + label + '</rowt>'; }
  },
  mark: function (s) { return String(s); },
  stack: { top: function () { return null; }, push: function () {}, pop: function () {} }
};
sandbox.TG.ui = ui;

function load(file) {
  const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
  vm.runInContext(code, sandbox, { filename: file });
}

['js/core.js', 'js/api.js', 'js/normalize.js', 'js/gold.js', 'js/notice.js',
  'js/sitefav.js', 'js/guishi.js', 'js/follow.js', 'js/search.js'].forEach(load);

const TG = sandbox.TG;
TG.toast = function (msg, kind) { toasts.push(String(msg) + (kind ? ':' + kind : '')); };

/* ------------------------------------------------------------------ 夹具 */

function env(data) { return { ok: true, status: 200, data: data, message: '', reason: '' }; }

let callReply = {};
function setCall(replies) {
  callReply = replies || {};
  TG.api.call = function (endpoint, params) {
    endpoints.push(endpoint);
    if (Object.prototype.hasOwnProperty.call(callReply, endpoint)) {
      const r = callReply[endpoint];
      if (r && r.__reject) return Promise.reject(new Error('network'));
      return Promise.resolve(env(r));
    }
    return Promise.resolve(env({}));
  };
  return TG.api.call;
}

TG.api.wp = function (opts) {
  wpCalls.push(opts && opts.path);
  if (!opts || opts.path === 'wp/v2/search') {
    return Promise.resolve(env([
      { id: 129931, title: '小黄纸条', subtype: 'infomation', url: 'https://www.talkghost.com/guishi/129931.html' },
      { id: 9001, title: '鬼压床', subtype: 'post' },
      { id: 9001, title: '重复文章', subtype: 'post' },
      { id: 777, title: '灵异圈话题', subtype: 'circle' }
    ]));
  }
  if (opts.path === 'wp/v2/users') {
    return Promise.resolve(env([{ id: 1500, name: '天机子', description: '写故事的人' }]));
  }
  return Promise.resolve(env([]));
};

const GOLDS = {
  getUserGoldData: { credit: '628', money: '999' },
  getGoldList: { pages: '2', unread: '29', data: [
    { id: 1, date: '2026-12-15 08:00:00', msg: '签到奖励 +2', credit: 630, money: 99 }
  ] },
  getGoldTop: [
    { id: 1500, name: '天机子', avatar: '', credit: '880', money: '999' }
  ]
};
const GUISHI = {
  'app/getInfomationCats': [
    { id: 249, name: '传统美食' },
    { id: 250, name: null, icon: 'https://www.talkghost.com/icon.png' }
  ],
  'app/getInfomationIndex': {
    cats: [{ id: 106, name: null, icon: 'https://www.talkghost.com/icon.png' }],
    list: { pages: 1, paged: 1, data: [{
      id: 129931, title: '小黄纸条', _date: '<span>2026-12-13</span>',
      content: { content: '<p>小黄纸条，各种纸条均可定制。</p>' },
      images: ['https://www.talkghost.com/a.jpg'],
      author: { id: 1500, name: '天机子' },
      cat: { term_id: 254, name: '民间工艺' },
      type: { type: 'for', text: '出售' }, price: '68', status: { status: 1, text: '已完成' },
      contact: { type: '联系方式', number: '13800000000' }
    }] }
  },
  'app/getInfomationSingle': {
    id: 129931, title: '小黄纸条',
    content: { content: '<p>小黄纸条，各种纸条均可定制。</p><script>alert(1)</script>' },
    price: '68', contact: { number: '13800000000' }, type: { text: '出售' }, status: { text: '已完成' }
  }
};
const FAV = {
  'app/getUserFavorites': { pages: 0, count: 1, data: [
    { id: 131699, title: '网页端收藏的故事', image: 'https://www.talkghost.com/b.jpg', excerpt: '摘要' }
  ] },
  checkFollowByids: { '1500': true },
  AuthorFollow: true,
  getlmyAuthorFollowers: [
    { my_data: { id: '1371', name: '我' }, user_data: { id: 1500, name: '天机子', avatar: '' },
      state: '<button class="follow">已关注</button>', b2zy_badges_html: '<i>VIP</i>' }
  ],
  getlmyAuthorFollowing: [],
  'app/getAnnouncements': { pages: 0, list: [] },
  getLatestAnnouncement: [{ title: '铭记历史，勿忘国耻', href: 'https://www.talkghost.com/announcement/131821.html', desc: '12月13日' }],
  'app/getAbout': { about: '160', privacy: '120', terms: '143' }
};

/* ================================================================== 关闭态 */

console.log('\n[A] 关闭态：零请求 + 空结果');
TG.state.set({ session: { ok: true, user: {} } });
TG.addon.load();
ok('A1 默认关闭', TG.state.get('addon.enabled') === false && TG.addon.on() === false);
setCall(Object.assign({}, GOLDS, GUISHI, FAV));
endpoints.length = 0;
wpCalls.length = 0;

Promise.all([
  TG.gold.credit(), TG.gold.list(1), TG.gold.top(),
  TG.notice.announcements(), TG.notice.latest(), TG.notice.aboutPages(),
  TG.sitefav.sync(),
  TG.guishi.cats(), TG.guishi.index('', 1), TG.guishi.detail('129931'),
  TG.follow.state(['1500']), TG.follow.follow('1500', true), TG.follow.followers(), TG.follow.following(),
  TG.search.search('纸条'), TG.api.search('纸条')
]).then(function (all) {
  ok('A2 18 个拓展端点零命中（service 层）', endpoints.length === 0,
    '实际 ' + endpoints.length + ' 次: ' + endpoints.join(','));
  ok('A3 wp/v2 搜索零请求', wpCalls.length === 0, '实际 ' + wpCalls.join(','));
  ok('A4 所有 service 返回空结果', all.every(function (r) {
    return r && (r.ok === false || r.gated === true) &&
      (!r.rows || r.rows.length === 0) && (!r.data || !r.data.hits || r.data.hits.length === 0);
  }));
  ok('A5 关注按钮 HTML 不渲染', TG.follow.buttonHTML('1500') === '');

  /* ================================================================ 开启态 */
  console.log('\n[B] 开启态：归一 / 白名单字段 / 去重');
  TG.addon.set(true, { silent: true });
  ok('B0 已开启且落盘', TG.addon.on() === true &&
    storage.tg_addon_enabled === 'true');

  endpoints.length = 0;
  return Promise.all([
    TG.gold.credit(), TG.gold.list(1), TG.gold.top(),
    TG.notice.announcements(), TG.notice.aboutPages(), TG.sitefav.sync(),
    TG.guishi.cats(), TG.guishi.index('', 1), TG.guishi.detail('129931'),
    TG.follow.state(['1500']), TG.follow.followers(), TG.search.search('纸条')
  ]);
}).then(function (r) {
  const credit = r[0], goldList = r[1], goldTop = r[2];
  const notices = r[3], about = r[4], fav = r[5];
  const cats = r[6], list = r[7], detail = r[8];
  const followState = r[9], fans = r[10], found = r[11];

  ok('B1 积分 credit 口径一致', credit.credit === '628');
  ok('B2 积分明细归一且 money 不进数据',
    goldList.rows.length === 1 && !JSON.stringify(goldList.rows).includes('money'),
    JSON.stringify(goldList.rows[0]));
  ok('B3 积分榜归一且 money 不进数据',
    goldTop.rows.length === 1 && !JSON.stringify(goldTop.rows).includes('money'));
  ok('B4 公告 latest 兜底', notices.rows.length === 1 && notices.rows[0].title.indexOf('铭记') === 0);
  ok('B5 关于页 160 不存在时只保留 120/143（本沙箱 wp 返回空 → 诚实空态）',
    about.ok === false && about.rows.length === 0);
  ok('B6 站点收藏回源写完整对象',
    fav.ok && fav.rows[0].id === '131699' && fav.rows[0].title === '网页端收藏的故事');
  ok('B7 本地 site_saved 已是对象数组', (function () {
    try {
      const parsed = JSON.parse(storage.tg_site_saved);
      return Array.isArray(parsed) && parsed[0] && parsed[0].title === '网页端收藏的故事';
    } catch (e) { return false; }
  })(), '原始值=' + String(storage.tg_site_saved).slice(0, 120));
  ok('B8 鬼市分类 name=null 用 id/icon 兜底', cats.rows.length === 2 &&
    cats.rows[1].name === '分类 250', JSON.stringify(cats.rows));
  ok('B9 鬼市条目归一只有内容字段',
    list.rows.length === 1 &&
    !JSON.stringify(list.rows[0]).includes('price') &&
    !JSON.stringify(list.rows[0]).includes('出售') &&
    !JSON.stringify(list.rows[0]).includes('contact') &&
    !JSON.stringify(list.rows[0]).includes('13800000000') &&
    !JSON.stringify(list.rows[0]).includes('status'),
    JSON.stringify(list.rows[0]));
  ok('B10 鬼市正文去标签 / 去脚本',
    detail.row && detail.row.content.indexOf('各种纸条均可定制') >= 0 &&
    detail.row.content.indexOf('<') < 0 && detail.row.content.indexOf('alert') < 0);
  ok('B11 关注状态 bool 映射', followState.map['1500'] === true);
  ok('B12 粉丝列表只取 user_data 纯 JSON',
    fans.rows.length === 1 && fans.rows[0].name === '天机子' &&
    !JSON.stringify(fans.rows[0]).includes('<button'));
  const hits = found.data.hits;
  ok('B13 搜索 subtype:id 去重（9001 只留一条）',
    hits.filter(function (h) { return h.subtype === 'post' && h.id === '9001'; }).length === 1);
  ok('B14 搜索四类齐全含鬼市 + 用户',
    ['post', 'circle', 'infomation', 'user'].every(function (s) {
      return hits.some(function (h) { return h.subtype === s; });
    }), hits.map(function (h) { return h.key; }).join(','));
  ok('B15 搜索走 GET wp 两接口',
    wpCalls.indexOf('wp/v2/search') >= 0 && wpCalls.indexOf('wp/v2/users') >= 0);

  const box = { innerHTML: '' };
  TG.search.renderResults(box, '纸条', found);
  ok('B16 分组渲染无裸 HTML',
    box.innerHTML.indexOf('文章') >= 0 && box.innerHTML.indexOf('鬼市') >= 0 &&
    box.innerHTML.indexOf('<script') < 0);
  const opened = [];
  TG.reader = { open: function (id) { opened.push('reader:' + id); } };
  TG.circle = { openTopic: function (id) { opened.push('circle:' + id); } };
  TG.guishi.openDetail = function (id) { opened.push('guishi:' + id); return Promise.resolve(null); };
  TG.overlays = { author: { open: function (k) { opened.push('user:' + k); } } };
  hits.forEach(function (h) { TG.search.jump(h); });
  ok('B17 四类跳转各归其位',
    opened.some(function (s) { return s.indexOf('reader:') === 0; }) &&
    opened.some(function (s) { return s.indexOf('circle:') === 0; }) &&
    opened.some(function (s) { return s.indexOf('guishi:129931') === 0; }) &&
    opened.some(function (s) { return s.indexOf('user:1500') === 0; }),
    opened.join(','));

  /* ================================================================ 降级 */
  console.log('\n[C] 失败降级：不白屏、不抛异常');
  setCall({
    getGoldList: { __reject: true },
    getGoldTop: { __reject: true },
    'app/getUserFavorites': { __reject: true },
    'app/getInfomationIndex': { __reject: true }
  });
  return Promise.all([TG.gold.list(1), TG.gold.top(), TG.sitefav.sync(), TG.guishi.index('', 1)]);
}).then(function (r) {
  ok('C1 积分失败读缓存并标注', r[0].cached === true && r[0].rows.length === 1,
    JSON.stringify(r[0]));
  ok('C2 积分榜失败读缓存', r[1].cached === true && r[1].rows.length === 1);
  ok('C3 收藏失败读缓存不白屏', r[2].ok === true && r[2].rows.length === 1);
  ok('C4 鬼市失败读缓存不白屏', r[3].ok === true && r[3].rows.length === 1);

  console.log('\n[D] 售卖字段专项：UI 不渲染 price / contact / 下单 / 发布');
  const root = { innerHTML: '' };
  TG.guishi.renderHome(root);
  return new Promise(function (resolve) { setTimeout(resolve, 60); }).then(function () {
    const html = String(root.innerHTML);
    const banned = ['出售', '68', '13800000000', '联系方式', '购买', '下单', '发布', 'insertInfomation'];
    const hit = banned.filter(function (w) { return html.indexOf(w) >= 0; });
    ok('D1 鬼市列表无售卖字段 / 入口', hit.length === 0, hit.join(','));

    setCall(GUISHI);
    TG.guishi.openDetail('129931');
    return new Promise(function (resolve) { setTimeout(resolve, 60); });
  }).then(function () {
    const detailHtml = String(sandbox.document.getElementById('screen-guishi').innerHTML);
    const banned = ['出售', '68', '13800000000', '联系方式', '购买', '下单', '发布'];
    const hit = banned.filter(function (w) { return detailHtml.indexOf(w) >= 0; });
    ok('D2 鬼市详情无售卖字段 / 入口', hit.length === 0, hit.join(','));
  });
}).then(function () {
  console.log('\n[结果] PASS=' + pass + ' FAIL=' + fail);
  if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
  process.exitCode = fail ? 1 : 0;
}).catch(function (err) {
  console.error('契约检查异常：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
