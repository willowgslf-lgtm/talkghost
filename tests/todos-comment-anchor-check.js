#!/usr/bin/env node
/**
 * todos-comment-anchor-check.js — TODOS T02 消息评论定位专项自检（零依赖）。
 *
 * Part A（circle.js 真源 + 脱敏夹具）：
 *   命中 comment_ID=101734 → 渲染 data-comment-id=101734 → scrollIntoView(block:center)
 *   + is-target → 2.6s 淡出；楼中楼 101748 同源；未命中静默降级；普通 openTopic 零回归。
 * Part B（overlays.js 真源）：
 *   comment_up(post_id=101734, link=circle/131687.html) → openTopicAnchored(131687,'101734')；
 *   markRead 先于定位；其它类型不传 target（post → reader.open / circle 非白名单 → openTopic）。
 *
 * 真实样本只保留 id 数字关系，昵称/头像全部脱敏（不入库 msg-real.json）。
 * 用法：node tests/todos-comment-anchor-check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const API = path.join(ROOT, 'js', 'api.js');
const CIRCLE = path.join(ROOT, 'js', 'circle.js');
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

/* 脱敏夹具：id 数字关系与真实样本一致，昵称 / 头像替换 */
const TOPIC = {
  topic_id: '131687',
  title: '定位测试帖子',
  content: '正文内容',
  author: { id: '9001', name: '用户甲', avatar: '' },
  meta: { ctime: '2026-12-11T15:50:18+08:00', comment: 3, vote: { up: 1, isset_up: false } },
  attachment: {}
};
const COMMENTS = {
  list: [
    {
      comment_ID: '101730', comment_content: '上一条评论', parent: '0',
      comment_author: { id: '9002', name: '用户乙', avatar: '' }, __date: '2026-12-11 15:49:00'
    },
    {
      comment_ID: '101734', comment_content: '目标评论', parent: '0',
      comment_author: { id: '9003', name: '用户丙', avatar: '' }, __date: '2026-12-11 15:50:18',
      child_comments: {
        list: [{
          comment_ID: '101748', comment_content: '楼中楼回复', parent: '101734',
          comment_author: { id: '9004', name: '用户丁', avatar: '' }, __date: '2026-12-11 16:02:10'
        }]
      }
    },
    {
      comment_ID: '101760', comment_content: '下一条评论', parent: '0',
      comment_author: { id: '9005', name: '用户戊', avatar: '' }, __date: '2026-12-11 16:10:00'
    }
  ],
  pages: 1
};

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function mkResp(body) {
  return {
    status: 200, ok: true,
    text: function () { return Promise.resolve(JSON.stringify(body)); },
    headers: { get: function () { return ''; } }
  };
}
/** 代理 /api/call 响应：api.js normalizeCall 会把 body.data 解成 res.data。 */
function callBody(payload) {
  return { ok: true, status: 200, data: payload };
}
function responder(endpoint) {
  if (endpoint === 'getDataByTopicId') return callBody(TOPIC);
  if (endpoint === 'getTopicCommentList') return callBody(COMMENTS);
  return callBody({});
}
function settle(rounds) {
  let p = Promise.resolve();
  for (let i = 0; i < (rounds || 60); i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/* ==========================================================================
 * Part A · circle.js harness
 * ========================================================================== */
function createCircleHarness() {
  const nodes = {};
  const timers = [];
  const calls = [];
  const toasts = [];
  const els = {};

  function makeCommentNode(cid) {
    const classes = [];
    const scrolls = [];
    return {
      cid: cid, classes: classes, scrolls: scrolls,
      getAttribute: function (name) { return name === 'data-comment-id' ? cid : null; },
      scrollIntoView: function (arg) { scrolls.push(arg || null); },
      classList: {
        add: function (c) { if (classes.indexOf(c) < 0) classes.push(c); },
        remove: function (c) { const i = classes.indexOf(c); if (i >= 0) classes.splice(i, 1); },
        contains: function (c) { return classes.indexOf(c) >= 0; },
        toggle: function () {}
      }
    };
  }

  function makeEl(id) {
    return {
      id: id, innerHTML: '', textContent: '', value: '', style: {},
      setAttribute: function () {}, getAttribute: function () { return null; },
      addEventListener: function () {}, querySelector: function () { return null; },
      querySelectorAll: function (sel) {
        if (sel !== '[data-comment-id]' || id !== 'cComments') return [];
        const ids = [];
        const re = /data-comment-id="(\d+)"/g;
        let m = null;
        while ((m = re.exec(this.innerHTML)) !== null) ids.push(m[1]);
        return ids.map(function (cid) {
          if (!nodes[cid]) nodes[cid] = makeCommentNode(cid);
          return nodes[cid];
        });
      },
      classList: { contains: function () { return false; }, add: function () {}, remove: function () {}, toggle: function () {} }
    };
  }
  ['circleBar', 'circleBody', 'cComments', 'cReplyInput', 'layer'].forEach(function (id) {
    els[id] = makeEl(id);
  });

  const sandbox = {
    console: console, Promise: Promise, Date: Date, Math: Math, Number: Number,
    String: String, Array: Array, Object: Object, JSON: JSON, Map: Map, Set: Set,
    Error: Error, RegExp: RegExp, isNaN: isNaN, isFinite: isFinite,
    parseInt: parseInt, parseFloat: parseFloat, encodeURIComponent: encodeURIComponent,
    setImmediate: setImmediate,
    setTimeout: function (fn, ms) {
      timers.push({ fn: fn, ms: Number(ms) || 0, cancelled: false, done: false });
      return timers.length;
    },
    clearTimeout: function (id) { if (id && timers[id - 1]) timers[id - 1].cancelled = true; },
    matchMedia: function () { return { matches: false }; },
    fetch: function (url, init) {
      let payload = {};
      try { payload = JSON.parse((init && init.body) || '{}'); } catch (err) { payload = {}; }
      const endpoint = String(payload.endpoint || '');
      calls.push({ endpoint: endpoint, params: payload });
      return Promise.resolve(mkResp(responder(endpoint, payload)));
    }
  };
  sandbox.window = sandbox;
  sandbox.document = {
    getElementById: function (id) { return els[id] || null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    addEventListener: function () {}
  };
  const TG = {
    util: { esc: esc, icon: function () { return '<i></i>'; }, num: num },
    ui: {
      on: function () {},
      avatar: function (name) { return '<avatar>' + esc(name) + '</avatar>'; },
      skeleton: function () { return '<skeleton></skeleton>'; },
      empty: function (x) { return '<empty>' + esc(x && x.title) + '</empty>'; },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      layer: function () { return els.layer; }
    },
    state: { get: function () { return { ok: true, user: { id: 9001 } }; }, set: function () {} },
    toast: function (msg, kind) { toasts.push(String(msg) + (kind ? ':' + kind : '')); }
  };
  sandbox.TG = TG;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(API, 'utf8'), sandbox, { filename: API });
  vm.runInContext(fs.readFileSync(CIRCLE, 'utf8'), sandbox, { filename: CIRCLE });

  return {
    TG: TG, els: els, nodes: nodes, calls: calls, toasts: toasts,
    /** 触发指定毫秒数的定时器（如 2600ms 淡出），不触碰 api.js 超时定时器。 */
    flushTimers: function (ms) {
      const due = timers.filter(function (t) { return !t.done && !t.cancelled && t.ms === ms; });
      due.forEach(function (t) { t.done = true; t.fn(); });
      return due.length;
    }
  };
}

/* ==========================================================================
 * Part B · overlays.js harness（消息点击分流）
 * ========================================================================== */
function createOverlayHarness(rows) {
  const calls = [];
  let clickHandler = null;

  function makeClicableEl(id) {
    const el = {
      id: id, innerHTML: '', disabled: false, textContent: '', style: {},
      setAttribute: function () {}, getAttribute: function () { return null; },
      addEventListener: function (type, fn) { if (type === 'click') clickHandler = fn; },
      querySelector: function () { return null; },
      classList: { contains: function () { return false; }, add: function () {}, remove: function () {}, toggle: function () {} }
    };
    return el;
  }
  const messageEl = makeClicableEl('layer-message');
  const bodyEl = makeClicableEl('msgBody');
  const readAllBtn = makeClicableEl('readAll');
  messageEl.querySelector = function (sel) {
    if (sel === '[data-ref="msgBody"]') return bodyEl;
    if (sel === '[data-action="msg-read-all"]') return readAllBtn;
    return null;
  };

  const sandbox = {
    console: console, Promise: Promise, Date: Date, Math: Math, Number: Number,
    String: String, Array: Array, Object: Object, JSON: JSON, Map: Map, Set: Set,
    Error: Error, RegExp: RegExp, isFinite: isFinite, isNaN: isNaN,
    parseInt: parseInt, parseFloat: parseFloat, encodeURIComponent: encodeURIComponent,
    setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate,
    URL: URL, fetch: function () { return Promise.resolve(mkResp({ ok: true, status: 200, data: {} })); }
  };
  sandbox.window = sandbox;
  sandbox.document = {
    readyState: 'complete',
    getElementById: function (id) { return id === 'layer-message' ? messageEl : null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    addEventListener: function () {},
    createElement: function () { return makeClicableEl('created'); },
    documentElement: { style: { setProperty: function () {}, removeProperty: function () {} } }
  };
  sandbox.addEventListener = function () {};
  sandbox.removeEventListener = function () {};
  sandbox.matchMedia = function () { return { matches: false }; };
  sandbox.requestAnimationFrame = function (fn) { return setTimeout(fn, 0); };

  const util = {
    esc: esc, icon: function () { return '<i></i>'; }, num: num,
    cls: function () { return Array.prototype.slice.call(arguments).filter(Boolean).join(' '); },
    raf: function (fn) { return setTimeout(fn, 0); },
    fmtDate: function () { return ''; }, fmtSize: function () { return ''; },
    parseDate: function () { return new Date(0); }, firstChar: function () { return '灵'; },
    ago: function () { return ''; }, mark: function (s) { return String(s); },
    debounce: function (fn) { return fn; }, throttle: function (fn) { return fn; }
  };
  const TG = {
    util: util,
    store: {
      get: function (k, fallback) { return fallback; },
      set: function () { return true; },
      del: function () {},
      bytes: function () { return 0; }
    },
    ui: {
      layer: function () { return messageEl; },
      on: function () {},
      empty: function (x) { return '<empty>' + esc(x && x.title) + '</empty>'; },
      skeleton: function () { return '<skeleton></skeleton>'; },
      avatar: function (name) { return '<avatar>' + esc(name) + '</avatar>'; },
      row: { c: function () { return ''; }, t: function () { return ''; } },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      init: function () {}, tabbar: function () {}, topbar: function () {}, setNotice: function () {}
    },
    state: { get: function () { return {}; }, set: function () {}, sub: function () {} },
    toast: function (msg, kind) { calls.push({ name: 'toast', args: [String(msg), kind] }); },
    api: {
      message: { list: function () { return Promise.resolve({ ok: true, status: 200, data: { rows: rows, unread: rows.length } }); } },
      get: function () { return Promise.resolve({ ok: true, status: 200, data: {} }); }
    },
    msgread: {
      keyOf: function (row, i) { return String(i); },
      markRead: function (key) { calls.push({ name: 'markRead', args: [key] }); },
      adopt: function () {}, applyToRows: function (r) { return r; },
      remaining: function () { return 0; }
    },
    circle: {
      openTopic: function (id) { calls.push({ name: 'openTopic', args: [String(id)] }); },
      openTopicAnchored: function (id, target) {
        calls.push({ name: 'openTopicAnchored', args: [String(id), String(target)] });
      }
    },
    data: { byId: function () { return null; }, registerEphemeral: function () {} },
    reader: { open: function (id) { calls.push({ name: 'reader.open', args: [String(id)] }); } }
  };
  sandbox.TG = TG;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(OVERLAYS, 'utf8'), sandbox, { filename: OVERLAYS });
  TG.overlays.message.open();

  return {
    TG: TG, calls: calls,
    /** 模拟点击第 i 条消息（data-msg-key === String(i)）。 */
    fireClick: function (i) {
      if (!clickHandler) return false;
      const item = makeClicableEl('item' + i);
      item.getAttribute = function (name) { return name === 'data-msg-key' ? String(i) : null; };
      item.parentNode = bodyEl;
      clickHandler({ target: item, preventDefault: function () {} });
      return true;
    }
  };
}

/* ==========================================================================
 * 执行
 * ========================================================================== */
(async function main() {
  console.log('=== TODOS 评论定位专项自检 ========');

  console.log('[A] circle.js 渲染 + 定位');
  const hit = createCircleHarness();
  hit.TG.circle.openTopicAnchored('131687', '101734');
  await settle();
  ok('详情按 link 帖子 id=131687 打开', hit.calls.some(function (c) {
    return c.endpoint === 'getDataByTopicId' && String(c.params.topic_id) === '131687';
  }));
  ok('评论请求 topicId 原样 / orderBy=DESC', hit.calls.some(function (c) {
    return c.endpoint === 'getTopicCommentList' && String(c.params.topicId) === '131687' && c.params.orderBy === 'DESC';
  }));
  ok('渲染 data-comment-id=101734', /data-comment-id="101734"/.test(hit.els.cComments.innerHTML));
  const cssSource = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  ok('CSS 独立高亮选择器 + reduced-motion', /\.tg-ctopic__comment\.is-target/.test(cssSource) &&
    /data-comment-id\]\.is-target/.test(cssSource) && /prefers-reduced-motion/.test(cssSource));
  const target = hit.nodes['101734'];
  ok('命中项 scrollIntoView(block:center)', !!target && target.scrolls.length === 1 &&
    target.scrolls[0].block === 'center');
  ok('命中项添加 is-target', !!target && target.classList.contains('is-target'));
  const faded = hit.flushTimers(2600);
  ok('2.6s 后移除 is-target', faded === 1 && !!target && !target.classList.contains('is-target'));

  const child = createCircleHarness();
  child.TG.circle.openTopicAnchored('131687', '101748');
  await settle();
  ok('楼中楼 101748 同源渲染 data-comment-id', /data-comment-id="101748"/.test(child.els.cComments.innerHTML));
  const childNode = child.nodes['101748'];
  ok('楼中楼命中定位 + 高亮', !!childNode && childNode.scrolls.length === 1 && childNode.classList.contains('is-target'));

  const miss = createCircleHarness();
  miss.TG.circle.openTopicAnchored('131687', '999999');
  await settle();
  ok('未命中：详情与列表正常渲染', /data-comment-id="101734"/.test(miss.els.cComments.innerHTML));
  ok('未命中：无 scroll / 无 is-target', Object.keys(miss.nodes).every(function (k) {
    return miss.nodes[k].scrolls.length === 0 && !miss.nodes[k].classList.contains('is-target');
  }));
  ok('未命中：无异常 toast', miss.toasts.length === 0);

  const plain = createCircleHarness();
  plain.TG.circle.openTopic('131687', 0);
  await settle();
  ok('普通 openTopic(topicId,index) 零定位', Object.keys(plain.nodes).every(function (k) {
    return plain.nodes[k].scrolls.length === 0;
  }));

  console.log('[B] overlays.js 消息分流');
  const MSG_ROWS = [
    {
      id: 6604, type: 'comment_up', type_text: '认同您的评论', post_id: 101734,
      post: { link: 'https://www.talkghost.com/circle/131687.html', post_type: 'circle' }
    },
    {
      id: 6632, type: 'comment_to_post_reply', type_text: '收到回复', post_id: 131687,
      post: { link: 'https://www.talkghost.com/circle/131687.html', post_type: 'circle' }
    },
    {
      id: 9001, type: 'comment', type_text: '普通文章', post_id: 99999,
      post: { link: 'https://www.talkghost.com/99999.html', post_type: 'post' }
    }
  ];
  const ov = createOverlayHarness(MSG_ROWS);
  await settle(20);
  ok('消息列表挂载成功', ov.fireClick(0));
  const anchored = ov.calls.filter(function (c) { return c.name === 'openTopicAnchored'; });
  const anchoredCall = anchored[0];
  ok('comment_up 走 openTopicAnchored', !!anchoredCall, anchoredCall && anchoredCall.args.join(','));
  ok('circleId=131687（只从 link 取）', !!anchoredCall && anchoredCall.args[0] === '131687');
  ok('target=101734（post_id）', !!anchoredCall && anchoredCall.args[1] === '101734');
  const markIdx = ov.calls.findIndex(function (c) { return c.name === 'markRead'; });
  const anchorIdx = ov.calls.findIndex(function (c) { return c.name === 'openTopicAnchored'; });
  ok('markRead 先于定位（已读态零回归）', markIdx >= 0 && anchorIdx > markIdx,
    'markRead@' + markIdx + ' < anchored@' + anchorIdx);

  ov.fireClick(1);
  ok('comment_to_post_reply 不传 target', ov.calls.some(function (c) {
    return c.name === 'openTopic' && c.args[0] === '131687' && c.args.length === 1;
  }));
  ov.fireClick(2);
  ok('post 类消息仍走 reader.open', ov.calls.some(function (c) {
    return c.name === 'reader.open' && c.args[0] === '99999';
  }));
  ok('post 类消息未被误定位', anchored.length === 1);

  console.log('\n=== 结果：PASS ' + pass + ' / FAIL ' + fail + ' ===');
  if (fail) {
    failures.forEach(function (f) { console.log('  - ' + f); });
    process.exitCode = 1;
  }
})().catch(function (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
