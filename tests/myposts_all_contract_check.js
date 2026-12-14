#!/usr/bin/env node
/**
 * myposts_all_contract_check.js — 「我的发布」全类型收录契约校验（零依赖）。
 *
 * 在 vm 沙箱里加载真实的 js/overlays.js（仅在 IIFE 末尾注入测试导出，不改产品代码），
 * 覆盖：
 *   1. 快讯 best-effort 归一（无 id 跳过、{data,pages} 与数组双形状、空数组不伪造）
 *   2. 三源 mergeRows：key 规则、去重（网络覆盖本机）、sortTs 倒序、老三参兼容
 *   3. 来源标签：文章 / 圈子 / 快讯 / 本机记录
 *   4. 打开分流：article→reader、circle→openTopic、newsflash→外链/诚实 toast
 *   5. 只读白名单：getNewsflashesList 三处齐备（js / Kotlin / server.py）
 *
 * 用法：node tests/myposts_all_contract_check.js
 * 退出：0 全通过；1 有失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const OVERLAYS = path.join(ROOT, 'js', 'overlays.js');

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

const handlers = Object.create(null);
const toasts = [];
const opened = [];
const readerOpened = [];
const topicsOpened = [];
const localRows = [
  { source: 'article', id: '900001', title: '本机文章', date: '2026-12-14T10:00:00' },
  { source: 'circle', topicId: 'local-topic-1', title: '本机圈子', time: 1765699200 },
];
let callReply = { ok: true, status: 200, data: { data: [], pages: 0 } };
let callError = false;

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
  isNaN: isNaN,
  Number: Number,
  String: String,
  Array: Array,
  Object: Object,
};
sandbox.window = sandbox;
sandbox.TG = {
  util: {
    esc: function (s) {
      return String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    },
    icon: function () { return ''; },
    num: function (v) { const n = Number(v); return Number.isFinite(n) ? n : 0; },
    parseDate: function (s) { return new Date(String(s)); },
    fmtDate: function (s) { return String(s || ''); },
    ago: function () { return ''; },
    clamp: function (s) { return String(s || ''); },
    debounce: function (fn) { return fn; },
  },
  ui: {
    on: function (action, fn) { handlers[action] = fn; },
    layer: function () { return null; },
    cover: function () { return ''; },
    empty: function () { return ''; },
    skeleton: function () { return ''; },
    row: function () { return ''; },
    stack: {
      push: function () {}, pop: function () {}, popAll: function () {},
      top: function () { return null; },
    },
  },
  state: { get: function () { return {}; }, set: function () {} },
  store: { get: function () { return []; }, set: function () {}, del: function () {} },
  prefs: { get: function () { return {}; }, save: function () {} },
  bus: { emit: function () {} },
  toast: function (msg, kind) { toasts.push(String(msg) + (kind ? ':' + kind : '')); },
  data: {
    byId: function () { return { id: '131699' }; },
    registerEphemeral: function () {},
    myPostsLocal: function () { return localRows; },
  },
  reader: { open: function (id) { readerOpened.push(String(id)); } },
  circle: {
    openTopic: function (id) { topicsOpened.push(String(id)); },
    listMyTopics: function () { return Promise.resolve({ rows: [], coverage: 'full' }); },
  },
  api: {
    myPosts: { list: function () { return Promise.resolve({ ok: true, status: 200, data: { rows: [] } }); } },
    call: function (endpoint, params) {
      if (endpoint !== 'getNewsflashesList') throw new Error('unexpected endpoint ' + endpoint);
      if (!params || params.term !== 0 || params.post_paged !== 1) throw new Error('bad newsflash params');
      if (callError) return Promise.reject(new Error('network'));
      return Promise.resolve(callReply);
    },
  },
  media: { getPhoto: function () { return Promise.resolve(''); }, delPhoto: function () {} },
};
sandbox.window.open = function (url, target, features) { opened.push([url, target, features]); };

// 只在内存里给 IIFE 末尾追加测试导出，磁盘上的产品代码保持原样。
const source = fs.readFileSync(OVERLAYS, 'utf8');
const tail = '})(window.TG = window.TG || {});';
if (!source.trimEnd().endsWith(tail)) throw new Error('overlays.js IIFE tail not found');
const injected = source.trimEnd().slice(0, -tail.length) +
  '\n  TG.__mypostsTest = {' +
  ' mergeRows: mergeRows,' +
  ' myPostRowHTML: myPostRowHTML,' +
  ' normalizeNewsflashRow: normalizeNewsflashRow,' +
  ' fetchNewsflash: fetchNewsflash,' +
  ' myPostSortTs: myPostSortTs,' +
  ' fetchSources: fetchSources' +
  ' };\n' + tail;
vm.runInNewContext(injected, sandbox, { filename: 'overlays.js' });
const T = sandbox.TG.__mypostsTest;
if (!T || typeof T.mergeRows !== 'function') throw new Error('test exports missing');

/* ------------------------------------------------------------------ 用例 */

function runNewsflash() {
  console.log('\n[1] 快讯归一：best-effort / 双形状 / 空数组诚实兜底');
  const row = T.normalizeNewsflashRow({
    id: 42,
    title: '<b>夜里的一点声音</b>',
    content: '<p>正文</p>',
    link: 'https://www.talkghost.com/news/42',
    date: '2026-12-13T08:30:00',
  });
  ok('快讯行归一 id/title/url', !!row && row.id === '42' && row.title === '夜里的一点声音' &&
    row.url === 'https://www.talkghost.com/news/42', JSON.stringify(row));
  ok('快讯 sortTs 用 myPostSortTs', !!row && row.sortTs === T.myPostSortTs('2026-12-13T08:30:00'));
  ok('快讯无 id 跳过（不伪造）',
    T.normalizeNewsflashRow({ title: '无 id' }) === null &&
    T.normalizeNewsflashRow({ id: '0', title: '占位' }) === null &&
    T.normalizeNewsflashRow(null) === null);

  callReply = { ok: true, status: 200, data: { data: [row, { title: '缺 id' }], pages: 1 } };
  return T.fetchNewsflash(4286).then(function (res) {
    ok('快讯 {data,pages} 形状 + partial 标注',
      res.ok && res.rows.length === 1 && res.rows[0].id === '42' && res.coverage === 'partial',
      JSON.stringify(res));

    callReply = { ok: true, status: 200, data: [row] };
    return T.fetchNewsflash(1371);
  }).then(function (res) {
    ok('快讯直接数组形状兼容', res.ok && res.rows.length === 1 && res.rows[0].id === '42');
    callReply = { ok: true, status: 200, data: { data: [], pages: 0 } };
    return T.fetchNewsflash(4286);
  }).then(function (res) {
    ok('快讯空数组 → rows 空、不报错、不伪造', res.ok && res.rows.length === 0 && res.error === '');
    callError = true;
    return T.fetchNewsflash(4286);
  }).then(function (res) {
    ok('快讯失败独立 catch，不抛异常', !res.ok && res.rows.length === 0 && Array.isArray(res.rows));
    callError = false;
    return T.fetchNewsflash(0);
  }).then(function (res) {
    ok('快讯无数字 id → idMissing（可由 wpId 重试）', !res.ok && res.idMissing === true);
  });
}

function runRest() {
  console.log('\n[2] mergeRows：三源归一 / key / 去重 / 倒序 / 三参兼容');
  const articles = [
    { id: '131699', title: '文章A', date: '2026-12-11T12:04:39', categories: ['民间奇谈'] },
    { id: '900001', title: '网络覆盖本机文章', date: '2026-12-14T09:00:00' },
  ];
  const circles = [
    { topic_id: 'b2ad129437p1i0', title: '圈子A', time: 1765766400, circle_name: '灵异圈' },
  ];
  const news = [
    { id: '77', title: '快讯A', date: '2026-12-12T08:00:00', url: 'https://www.talkghost.com/news/77' },
  ];
  const merged = T.mergeRows(articles, circles, localRows, news);
  const byKey = Object.create(null);
  merged.forEach(function (r) { byKey[r.key] = r; });

  ok('key 规则 article/circle/newsflash',
    !!byKey['article:131699'] && !!byKey['circle:b2ad129437p1i0'] && !!byKey['newsflash:77'],
    Object.keys(byKey).join(','));
  ok('网络覆盖本机且保留 network local=false',
    byKey['article:900001'].title === '网络覆盖本机文章' && byKey['article:900001'].local === false);
  ok('网络覆盖本机 + 未覆盖的本机留痕仍标注',
    byKey['circle:b2ad129437p1i0'].local === false &&
    !!byKey['circle:local-topic-1'] && byKey['circle:local-topic-1'].local === true);
  ok('快讯行字段归一', byKey['newsflash:77'].source === 'newsflash' &&
    byKey['newsflash:77'].url === 'https://www.talkghost.com/news/77');
  ok('无重复 key', merged.length === Object.keys(byKey).length,
    'rows=' + merged.length + ' keys=' + Object.keys(byKey).length);
  let ordered = true;
  for (let i = 1; i < merged.length; i += 1) if (merged[i].sortTs > merged[i - 1].sortTs) ordered = false;
  ok('sortTs 倒序', ordered);

  const legacy = T.mergeRows(articles, circles, localRows);
  ok('老三参调用不产生 newsflash 行（向后兼容）',
    legacy.length === 4 && legacy.every(function (r) { return r.source !== 'newsflash'; }),
    'legacy rows=' + legacy.length);

  console.log('\n[3] 来源标签：文章 / 圈子 / 快讯 / 本机记录');
  const htmlOf = function (row) { return T.myPostRowHTML(row); };
  ok('文章标签', htmlOf(merged[0]).indexOf('tg-myposts__src--article') >= 0);
  ok('圈子标签', htmlOf(byKey['circle:b2ad129437p1i0']).indexOf('tg-myposts__src--circle') >= 0);
  ok('快讯标签文案', htmlOf(byKey['newsflash:77']).indexOf('tg-myposts__src--newsflash') >= 0 &&
    htmlOf(byKey['newsflash:77']).indexOf('>快讯<') >= 0);
  const localOnly = T.mergeRows([], [], [localRows[0]])[0];
  ok('本机记录角标', htmlOf(localOnly).indexOf('本机记录') >= 0);

  console.log('\n[4] 打开分流：article→reader / circle→openTopic / newsflash→外链或 toast');
  const el = function (attrs) {
    return { getAttribute: function (k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; } };
  };
  handlers['open-my-post'](el({
    'data-source': 'newsflash', 'data-url': 'https://www.talkghost.com/news/77', 'data-id': '77',
  }));
  ok('快讯有链接 → window.open(_blank,noopener)',
    opened.length === 1 && opened[0][0] === 'https://www.talkghost.com/news/77' &&
    opened[0][1] === '_blank' && opened[0][2] === 'noopener', JSON.stringify(opened));
  handlers['open-my-post'](el({ 'data-source': 'newsflash', 'data-id': '78', 'data-url': '' }));
  ok('快讯无链接 → 诚实 toast，不进 reader',
    toasts.some(function (t) { return t.indexOf('快讯请前往站点查看') === 0; }) && readerOpened.length === 0);
  handlers['open-my-post'](el({ 'data-source': 'circle', 'data-topic-id': 'b2ad129437p1i0' }));
  ok('圈子 → openTopic', topicsOpened.length === 1 && topicsOpened[0] === 'b2ad129437p1i0');
  handlers['open-my-post'](el({ 'data-source': 'article', 'data-id': '131699' }));
  ok('文章 → reader.open', readerOpened.length === 1 && readerOpened[0] === '131699');

  console.log('\n[5] 只读白名单三处齐备');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8');
  const ktSrc = fs.readFileSync(
    path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'talkghost', 'reader', 'proxy', 'Router.kt'), 'utf8');
  const pySrc = fs.readFileSync(path.join(ROOT, 'server.py'), 'utf8');
  ok('js/api.js READ_ONLY_ENDPOINTS', /getNewsflashesList:\s*1/.test(apiSrc));
  ok('Router.kt ANON_ENDPOINTS', /"getNewsflashesList"/.test(ktSrc));
  ok('server.py ANON_ENDPOINTS', /"getNewsflashesList"/.test(pySrc));
}

runNewsflash().then(function () {
  runRest();
  console.log('\n结果：PASS=' + pass + ' FAIL=' + fail);
  if (fail) {
    failures.forEach(function (f) { console.error('  FAILED: ' + f); });
    process.exit(1);
  }
  process.exit(0);
}).catch(function (err) {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
