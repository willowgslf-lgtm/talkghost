#!/usr/bin/env node
/**
 * circle_feed_parse_check.js — 真机 bug「灵异圈动态流抓不到」的回归测试。
 *
 * 用 Node + vm 加载真实 js/api.js 与 js/circle.js，完整模拟三层链路：
 *   站点 getTopicList {pages:44, data:[11条]}
 *     → Kotlin 代理 normalizeCallResult 抽出 data → {ok:true,status:200,data:[11条]}
 *     → HTTP fetch 返回该 JSON 文本
 *     → api.js normalizeCall → env.data = [11条]（代理已把站点 data 上抽一层）
 *     → circle.js loadFeed 解析
 *
 * 覆盖：
 *   1. res.data 本身是数组（pages 被代理丢弃）→ 渲染 11 条，标题/作者/圈子正确。
 *   2. res.data 是对象 {list, pages}（未抽 data 的兼容形态）→ 同样 11 条。
 *   3. 反向用例：把新解析换回旧逻辑，同一响应下渲染 0 条（证明 bug 与修复都真实有效）。
 *   4. 评论 getTopicCommentList 的 res.data 本身是数组 → 评论正确渲染。
 *
 * 用法：node tests/circle_feed_parse_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const API = path.join(ROOT, 'js', 'api.js');
const CIRCLE = path.join(ROOT, 'js', 'circle.js');
const TOPICLIST = JSON.parse(fs.readFileSync(path.join(ROOT, 'site_probe', 'topiclist.json'), 'utf8'));
const CIRCLES = JSON.parse(fs.readFileSync(path.join(ROOT, 'site_probe', 'circles.json'), 'utf8'));
const TOPICS = TOPICLIST.data;

/** 构造代理 normalizeCallResult 的 HTTP 响应体：{ok,status,data}。 */
function proxyBody(data) {
  return { ok: true, status: 200, data: data };
}

/** 评论结构兼容用例的样本（按站点 normalizeComment 期望字段构造）。 */
const COMMENT_ROWS = [
  { comment_id: 9001, content: '第一条真实评论', author: { name: '夜半三更', avatar: '' }, date: '2026-12-02 18:00:00', comment_parent: 0 },
  { comment_id: 9002, content: '第二条真实评论', author: { name: '猫廿叁', avatar: '' }, date: '2026-12-02 19:00:00', comment_parent: 0 }
];

/**
 * 构造一个加载了真实 api.js + 指定 circle.js 源码的沙箱。
 * @param {string} circleSource 要加载的 circle.js 源码（修复版或反向旧逻辑版）
 * @param {function(string,Object):Object} responder 按 endpoint 返回代理响应体
 */
function createHarness(circleSource, responder) {
  const els = {};
  const toasts = [];
  const calls = [];

  function makeEl(id) {
    return {
      id: id,
      innerHTML: '',
      textContent: '',
      value: '',
      style: {},
      setAttribute: function () {},
      getAttribute: function () { return null; },
      addEventListener: function () {},
      querySelector: function () { return null; },
      classList: {
        contains: function () { return false; },
        add: function () {},
        remove: function () {},
        toggle: function () {}
      }
    };
  }
  ['circleBar', 'circleBody', 'cComments', 'cReplyInput'].forEach(function (id) {
    els[id] = makeEl(id);
  });

  const sandbox = {
    console: console,
    Promise: Promise,
    Date: Date,
    Math: Math,
    Number: Number,
    String: String,
    Array: Array,
    Object: Object,
    JSON: JSON,
    Map: Map,
    Error: Error,
    RegExp: RegExp,
    isNaN: isNaN,
    parseInt: parseInt,
    parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setImmediate: setImmediate,
    fetch: function (url, init) {
      let payload = {};
      try {
        payload = JSON.parse((init && init.body) || '{}');
      } catch (err) {
        payload = {};
      }
      const endpoint = String(payload.endpoint || '');
      calls.push(endpoint);
      const body = responder(endpoint, payload);
      return Promise.resolve({
        status: 200,
        ok: true,
        text: function () { return Promise.resolve(JSON.stringify(body)); },
        headers: { get: function () { return ''; } }
      });
    }
  };
  sandbox.window = sandbox;
  sandbox.document = {
    getElementById: function (id) { return els[id] || null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    addEventListener: function () {}
  };

  // 对齐 js/core.js 的 U.num：非法值返回 null，而非 0。
  const TG = {
    util: {
      esc: function (s) {
        return String(s === undefined || s === null ? '' : s)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;')
          .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      },
      icon: function () { return '<i class="mock-icon"></i>'; },
      num: function (v) {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      }
    },
    ui: {
      on: function () {},
      avatar: function (name) { return '<img alt="' + name + '">'; },
      skeleton: function () { return '<div class="tg-skeleton"></div>'; },
      empty: function (o) { return '<div class="tg-empty">' + String((o && o.title) || '') + '</div>'; },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      layer: function () { return makeEl('layer'); }
    },
    state: {
      get: function () { return { ok: true, user: { id: 1 } }; },
      set: function () {}
    },
    toast: function (msg, kind) { toasts.push({ msg: String(msg), kind: kind || '' }); }
  };
  sandbox.TG = TG;
  sandbox.window.TG = TG;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(API, 'utf8'), sandbox, { filename: API });
  vm.runInContext(circleSource, sandbox, { filename: CIRCLE });
  return { TG: TG, els: els, calls: calls, toasts: toasts };
}

/** 等待 mount 触发的 loadCircles → loadFeed → renderBody 微任务链走完。 */
function settle() {
  let p = Promise.resolve();
  for (let i = 0; i < 80; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/** 按 endpoint 分派的默认响应：getTopicList 用真实 11 条，其余用真实圈子样本。 */
function defaultResponder(topicData) {
  return function (endpoint) {
    if (endpoint === 'getTopicList') return proxyBody(topicData);
    if (endpoint === 'getAllCircleData') return proxyBody(CIRCLES);
    if (endpoint === 'getTopicCommentList') return proxyBody(COMMENT_ROWS);
    return proxyBody(null);
  };
}

function countArticles(html) {
  // v4 FB 信息流：卡片类名由 .tg-topic 改为 .fb-card
  return (String(html).match(/class="fb-card"/g) || []).length;
}

async function run() {
  // Normalize CRLF to LF so the string-based reverse-case assertions match
  // regardless of the checkout's line-ending convention on Windows.
  const fixedSource = fs.readFileSync(CIRCLE, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(fixedSource.length > 1000, 'circle.js 源码读取失败');

  // 1. 真实样本：代理抽出 data 后 res.data 是数组（pages 丢失）。
  const a = createHarness(fixedSource, defaultResponder(TOPICS));
  a.TG.circle.mount({ innerHTML: '' });
  await settle();
  const htmlA = a.els.circleBody.innerHTML;
  assert.strictEqual(countArticles(htmlA), TOPICS.length,
    'Case1：getTopicList 返回 ' + TOPICS.length + ' 条时应渲染同样数量的动态卡，实际 html=' + htmlA.slice(0, 300));
  // 断言值取自 fixture 自身：site_probe/*.json 会随时重新抓取（首条内容会变），
  // 写死「猫廿叁 / 记录 / 131015」会在 fixture 刷新后变成假失败。
  const first = TOPICS[0] || {};
  const firstAuthor = String((first.author && first.author.name) || '');
  const firstTitle = String(first.title || '');
  const firstCircle = String((first.circle && first.circle.name) || '');
  const firstId = String(first.topic_id === undefined ? '' : first.topic_id);
  assert.ok(firstAuthor && htmlA.indexOf(firstAuthor) >= 0,
    'Case1：首条作者「' + firstAuthor + '」应为真实数据，actual html=' + htmlA.slice(0, 300));
  assert.ok(firstTitle && htmlA.indexOf(firstTitle.slice(0, 12)) >= 0,
    'Case1：首条标题「' + firstTitle + '」应为真实数据');
  assert.ok(firstCircle && htmlA.indexOf(firstCircle) >= 0,
    'Case1：首条圈子「' + firstCircle + '」应来自 t.circle.name');
  assert.ok(firstId && htmlA.indexOf('data-id="' + firstId + '"') >= 0,
    'Case1：首条 topic_id ' + firstId + ' 应为真实数据');
  assert.ok(a.calls.indexOf('getTopicList') >= 0, 'Case1：应真实发起 getTopicList 调用');

  // 2. 兼容未抽 data 的形态：res.data = {list:[...], pages:44}。
  const b = createHarness(fixedSource, defaultResponder({ list: TOPICS, pages: TOPICLIST.pages }));
  b.TG.circle.mount({ innerHTML: '' });
  await settle();
  assert.strictEqual(countArticles(b.els.circleBody.innerHTML), TOPICS.length,
    'Case2：res.data={list,pages} 形态也应渲染 ' + TOPICS.length + ' 条');

  // 3. 反向用例：换回旧解析逻辑，同一响应下必须渲染 0 条，证明 bug 与修复都真实有效。
  const newFragment = '      const list = Array.isArray(res.data)\n' +
    '        ? res.data\n' +
    '        : (data.data || data.list || []);';
  const oldFragment = '      const list = data.data || data.list || [];';
  assert.ok(fixedSource.indexOf(newFragment) >= 0, '反向用例：未找到修复代码片段，检查 circle.js 是否已是修复版');
  const buggySource = fixedSource.replace(newFragment, oldFragment);
  assert.notStrictEqual(buggySource, fixedSource, '反向用例：替换失败');
  const c = createHarness(buggySource, defaultResponder(TOPICS));
  c.TG.circle.mount({ innerHTML: '' });
  await settle();
  assert.strictEqual(countArticles(c.els.circleBody.innerHTML), 0,
    'Case3：旧逻辑在同一响应下应渲染 0 条（复现空列表 bug）');
  assert.ok(c.els.circleBody.innerHTML.indexOf('还没有动态') >= 0,
    'Case3：旧逻辑应落到空态文案');

  // 4. 评论列表：res.data 本身是数组时也要能渲染（loadComments 层级兼容）。
  const d = createHarness(fixedSource, defaultResponder(TOPICS));
  d.TG.circle.mount({ innerHTML: '' });
  await settle();
  d.TG.circle.openTopic(131015, 0);
  await settle();
  const commentHtml = d.els.cComments.innerHTML;
  assert.ok(commentHtml.indexOf('第一条真实评论') >= 0 && commentHtml.indexOf('第二条真实评论') >= 0,
    'Case4：res.data 为数组时评论应渲染，实际 html=' + commentHtml.slice(0, 300));

  console.log('CIRCLE_FEED_PARSE_CHECK: PASS (4/4)');
}

run().catch(function (err) {
  console.error('CIRCLE_FEED_PARSE_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
