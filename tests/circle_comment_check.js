#!/usr/bin/env node
/**
 * circle_comment_check.js — 「灵异圈评论打不开」修复的独立回归验证。
 *
 * 与 tests/circle_comments_check.js（工程师自测）刻意保持独立：
 *   本文件不伪造 TG.ui，而是把真实 js/core.js、js/ui.js、js/api.js、js/circle.js
 *   一起放进 vm 沙箱，并走真实的 document click 事件委托（TG.ui.init →
 *   ui.onClick → circle.js 的 ui.on 注册表 → openTopicDetail），
 *   因此「点开动态 → 拉评论 → 渲染 → 点重新加载」整条链路都是线上的同一份代码。
 *
 * 站点真实约束（2026-12-10 实测）：
 *   getTopicCommentList 的 orderBy 只接受 ASC / DESC；
 *   'new' → 403 circle_error「参数错误」；不传 → 403「错误的参数」；DESC → 200。
 *   成功响应：{list:[{comment_ID, comment_content, comment_author{name,avatar},
 *              __date, _date, date(HTML), parent, child_comments:{list:[]}, floor, …}],
 *              pages:N}；无评论时为 {list:[], pages:0}。
 *
 * 用例：
 *   1  排序参数（运行时 + 静态断言）
 *   2  真实 fixture 渲染（3 条 / 正文 / 作者 / 时间 / pages=1 无「加载更多」）
 *   3  无评论空态
 *   4  403 失败态（可见错误 + 中文 + 无英文 code + 重新加载按钮 + 重试可自愈）
 *   5  网络异常失败态（不残留骨架屏）
 *   6  二级回复只展开一层
 *   7  反向用例（orderBy / 字段映射 / 时间映射 三组，证明测试有检出能力）
 *   8  三处 circle.js 一致性（sha256 + node --check + js/ 无 0 字节文件）
 *
 * 用法：node tests/circle_comment_check.js
 * 退出码：0 全绿；1 有用例失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = {
  core: path.join(ROOT, 'js', 'core.js'),
  ui: path.join(ROOT, 'js', 'ui.js'),
  api: path.join(ROOT, 'js', 'api.js'),
  circle: path.join(ROOT, 'js', 'circle.js')
};
const CIRCLE_COPIES = [
  path.join(ROOT, 'js', 'circle.js'),
  path.join(ROOT, 'web', 'js', 'circle.js'),
  path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'js', 'circle.js')
];
const FIXTURE = path.join(__dirname, 'fixtures', 'circle_comments_real.json');

const TOPIC_ID = 131334;

/* ==========================================================================
 * 站点响应样本
 * ========================================================================== */

/** 动态流样本：打开详情需要 feed.list[index] 有对应 topic_id。 */
const REAL_TOPICS = {
  pages: 1,
  data: [{
    topic_id: TOPIC_ID,
    title: '半夜路过老家属院',
    content: '夜里十二点从老院门口过，听见有人喊我小名。',
    data: { type: 'say' },
    meta: { ctime: '2026-12-02T16:23:16+08:00', comment: 3, vote: { up: 2, isset_up: false } },
    author: { id: '1774', name: '止卿尘', avatar: 'https://cdn.example.com/a.webp' },
    circle: { id: 219, name: '灵异' }
  }]
};

/** 真实评论 fixture（2026-12-10 线上抓取，3 条，pages=1）。 */
const REAL_FIXTURE = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

/** 一条评论（含二级回复 + 三级回复，用于验证「只展开一层」）。 */
const COMMENTS_WITH_CHILD = {
  pages: 1,
  list: [{
    floor: 3,
    comment_ID: '101602',
    comment_content: '上下车那段路可有监控',
    comment_author: { id: '1774', name: '止卿尘', avatar: 'https://cdn.example.com/a.webp' },
    parent: '0',
    __date: '2026-12-06 08:55:37',
    _date: '12月6日',
    date: '<time class="b2timeago" datetime="2026-12-06 08:55:37">12月6日</time>',
    child_comments: {
      list: [{
        comment_ID: '101603',
        comment_content: '有的，路口那个能拍到',
        comment_author: { id: '2001', name: '夜半三更', avatar: '' },
        parent: '101602',
        __date: '2026-12-06 09:10:02',
        _date: '12月6日',
        date: '<time datetime="2026-12-06 09:10:02">12月6日</time>',
        child_comments: {
          list: [{
            comment_ID: '101604',
            comment_content: '这条三级回复不该显示',
            comment_author: { id: '2002', name: '不该出现的孙回复', avatar: '' },
            parent: '101603',
            __date: '2026-12-06 09:20:00'
          }],
          count: 1,
          paged: 1,
          pages: 1
        }
      }],
      count: 1,
      paged: 1,
      pages: 1
    }
  }]
};

/* ==========================================================================
 * 测试框架（极简，逐条打印 PASS / FAIL）
 * ========================================================================== */

const results = [{ name: '', ok: true, errors: [] }];

function CURRENT() {
  return results[results.length - 1];
}

/**
 * 运行一个用例；用例内任何断言异常都记为 FAIL 并继续跑下一个用例。
 * @param {string} name 用例名
 * @param {function():Promise<void>} fn
 */
async function CASE(name, fn) {
  const rec = { name: name, ok: true, errors: [] };
  results.push(rec);
  try {
    await fn();
  } catch (err) {
    rec.ok = false;
    rec.errors.push(err && err.message ? err.message : String(err));
  }
  if (rec.ok) {
    console.log('PASS  ' + name);
  } else {
    console.log('FAIL  ' + name);
    rec.errors.forEach(function (e) {
      console.log('      · ' + e.replace(/\n/g, '\n        '));
    });
  }
  return rec;
}

/** 断言：条件为真，否则抛错并带上上下文。 */
function ok(cond, message) {
  if (!cond) throw new Error(message);
}

/** 断言：a === b；失败时打印 expected / actual。 */
function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(label + '：expected=' + JSON.stringify(expected) + '，actual=' + JSON.stringify(actual));
  }
}

/* ==========================================================================
 * 沙箱：真实 core.js + ui.js + api.js + circle.js + 假 DOM / 假 fetch
 * ========================================================================== */

/**
 * 创建内存 DOM 元素。getElementById 只返回预先登记的 id（对齐真实 DOM：
 * 不存在的 id 返回 null），避免「元素缺失」类 bug 被永远掩盖。
 * @param {string} id
 */
function makeEl(id) {
  const attrs = { id: id };
  const el = {
    id: id,
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    style: {},
    parentNode: null,
    classList: {
      _set: {},
      add: function (c) { this._set[c] = 1; },
      remove: function (c) { delete this._set[c]; },
      toggle: function (c) { if (this._set[c]) delete this._set[c]; else this._set[c] = 1; },
      contains: function (c) { return !!this._set[c]; }
    },
    getAttribute: function (k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    setAttribute: function (k, v) { attrs[k] = String(v); },
    removeAttribute: function (k) { delete attrs[k]; },
    hasAttribute: function (k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    addEventListener: function () {},
    removeEventListener: function () {},
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    closest: function () { return null; },
    appendChild: function (n) { return n; },
    focus: function () {},
    blur: function () {}
  };
  return el;
}

/**
 * 构造一个完整沙箱。
 * @param {string} circleSource 待验证的 circle.js 源码
 * @param {function(string,Object):Object} responder (endpoint, payload) → 代理响应
 *        返回 {status, body}；返回 {reject:Error} 表示 fetch 直接 reject。
 */
function createHarness(circleSource, responder) {
  const els = {};
  ['circleBody', 'circleBar', 'layer-circle', 'layer-sheet', 'layer-reader',
    'cComments', 'cReplyInput', 'mainScroll', 'postTitle', 'postContent', 'postCount'
  ].forEach(function (id) { els[id] = makeEl(id); });

  const listeners = {};
  const log = { fetch: [], clicks: [] };

  const storeMap = {};
  const localStorage = {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(storeMap, k) ? storeMap[k] : null; },
    setItem: function (k, v) { storeMap[k] = String(v); },
    removeItem: function (k) { delete storeMap[k]; },
    key: function (i) { return Object.keys(storeMap)[i] || null; },
    clear: function () { Object.keys(storeMap).forEach(function (k) { delete storeMap[k]; }); }
  };
  Object.defineProperty(localStorage, 'length', { get: function () { return Object.keys(storeMap).length; } });

  const document = {
    getElementById: function (id) { return Object.prototype.hasOwnProperty.call(els, id) ? els[id] : null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    addEventListener: function (type, fn) { listeners[type] = fn; },
    removeEventListener: function () {},
    createElement: function () { return makeEl('created'); },
    documentElement: { style: { setProperty: function () {} } },
    body: makeEl('body')
  };

  const sandbox = {
    console: console,
    Date: Date,
    Math: Math,
    JSON: JSON,
    Promise: Promise,
    Object: Object,
    Array: Array,
    String: String,
    Number: Number,
    Boolean: Boolean,
    Map: Map,
    Set: Set,
    Error: Error,
    TypeError: TypeError,
    RegExp: RegExp,
    isNaN: isNaN,
    parseInt: parseInt,
    parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    setImmediate: setImmediate,
    AbortController: AbortController,
    localStorage: localStorage,
    location: { pathname: '/', search: '', hash: '', origin: 'https://app.local' },
    navigator: { userAgent: 'node-regression' },
    document: document,
    fetch: function (url, init) {
      let payload = {};
      try {
        payload = JSON.parse((init && init.body) || '{}');
      } catch (err) {
        payload = {};
      }
      const endpoint = String(payload.endpoint || '');
      log.fetch.push({ url: String(url), endpoint: endpoint, payload: payload });
      const out = responder(endpoint, payload);
      if (out && out.reject) return Promise.reject(out.reject);
      const status = (out && out.status) || 200;
      const body = out ? out.body : null;
      return Promise.resolve({
        status: status,
        ok: status >= 200 && status < 300,
        headers: { get: function () { return ''; } },
        text: function () { return Promise.resolve(JSON.stringify(body === undefined ? null : body)); },
        blob: function () { return Promise.resolve(null); }
      });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = function (type, fn) { listeners[type] = fn; };
  sandbox.removeEventListener = function () {};
  sandbox.history = {
    state: null,
    pushState: function (s) { this.state = s; },
    replaceState: function (s) { this.state = s; },
    back: function () {}
  };

  vm.createContext(sandbox);
  ['core', 'ui', 'api'].forEach(function (key) {
    vm.runInContext(fs.readFileSync(SRC[key], 'utf8'), sandbox, { filename: SRC[key] });
  });
  vm.runInContext(circleSource, sandbox, { filename: SRC.circle });

  const TG = sandbox.TG;
  ok(TG && TG.circle && typeof TG.circle.mount === 'function', 'circle.js 未导出 TG.circle.mount');

  // 真实入口：ui.init() 在 document 上挂 click 委托；circle.bind() 注册 data-action 处理器。
  TG.ui.init();
  ok(typeof listeners.click === 'function', 'ui.init() 未在 document 上注册 click 委托');
  TG.circle.bind();
  // 登录态：未登录时 mount 只渲染登录引导，不会拉圈子数据。
  TG.state.set({ session: { ok: true, user: { id: 1, name: '测试用户' } } });

  const harness = {
    TG: TG,
    els: els,
    log: log,
    /**
     * 模拟用户点击某个 data-action 元素（走真实 ui.onClick 委托）。
     * @param {string} action data-action 值
     * @param {Object} [attrs] 额外属性（如 data-id / data-index）
     */
    click: function (action, attrs) {
      const own = Object.assign({ 'data-action': action }, attrs || {});
      const node = makeEl('click-target');
      Object.keys(own).forEach(function (k) { node.setAttribute(k, own[k]); });
      node.closest = function (sel) { return sel === '[data-action]' ? node : null; };
      log.clicks.push({ action: action, attrs: attrs || {} });
      listeners.click({
        target: node,
        preventDefault: function () {},
        stopPropagation: function () {}
      });
    },
    /** 引导：mount 圈子 Tab，等首屏动态流就绪。 */
    boot: async function () {
      TG.circle.mount(els.circleBody);
      await settle();
    },
    /** 打开动态详情（走真实点击委托），等评论渲染。 */
    openTopic: async function () {
      harness.click('circle-open', { 'data-id': String(TOPIC_ID), 'data-index': '0' });
      await settle();
      return els.cComments.innerHTML;
    },
    /** 取最后一次 getTopicCommentList 的请求参数。 */
    lastCommentParams: function () {
      for (let i = log.fetch.length - 1; i >= 0; i -= 1) {
        if (log.fetch[i].endpoint === 'getTopicCommentList') return log.fetch[i].payload;
      }
      return null;
    },
    /** getTopicCommentList 被调用次数。 */
    commentCalls: function () {
      return log.fetch.filter(function (f) { return f.endpoint === 'getTopicCommentList'; }).length;
    }
  };

  return harness;
}

/** 等待 vm 内的 Promise 链走完（setImmediate 轮转足够覆盖 mount → feed → comments）。 */
function settle(rounds) {
  let p = Promise.resolve();
  const n = rounds || 40;
  for (let i = 0; i < n; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/* ==========================================================================
 * 响应构造：显式模拟站点侧的真实约束
 * ========================================================================== */

/** 代理成功响应体：{ok:true,status:200,data} 经 HTTP 200 返回。 */
function okResp(data) {
  return { status: 200, body: { ok: true, status: 200, data: data } };
}

/** 代理失败响应体：站点非 200 时归一成 {ok:false,status:站点状态,data:站点payload}。 */
function siteErrResp(status, code, message) {
  return {
    status: 200,
    body: { ok: false, status: status, data: { code: code, message: message, data: { status: status } } }
  };
}

/**
 * 模拟站点真实行为：getTopicCommentList 只认 ASC / DESC，其余一律 403。
 * @param {Object} payload {list, pages} 或 {list:[]}
 * @param {Object} [opt] {commentMode:'ok'|'403'|'reject', topicMode:'ok'|'reject'}
 */
function siteResponder(payload, opt) {
  const o = opt || {};
  return function (endpoint, params) {
    if (endpoint === 'getTopicList') {
      if (o.topicMode === 'reject') return { reject: new Error('offline') };
      return okResp(REAL_TOPICS);
    }
    if (endpoint === 'getAllCircleData') return okResp({ tags: [], list: [] });
    if (endpoint === 'getTopicCommentList') {
      if (o.commentMode === 'reject') return { reject: new Error('network down') };
      if (o.commentMode === '403') return siteErrResp(403, 'circle_error', '参数错误');
      const orderBy = String((params && params.orderBy) || '');
      if (orderBy !== 'ASC' && orderBy !== 'DESC') return siteErrResp(403, 'circle_error', '参数错误');
      return okResp(payload);
    }
    return okResp(null);
  };
}

/* ==========================================================================
 * 源码静态检查辅助
 * ========================================================================== */

/**
 * 去掉注释，只留可执行代码。
 * circle.js 的文件头/函数注释里会引用 `orderBy:'new'` 这种「历史踩坑说明」，
 * 静态断言必须先剥注释，否则会把说明文字误判成业务代码（测试自身的 bug）。
 * @param {string} src
 * @returns {string}
 */
function stripComments(src) {
  const lines = String(src).split('\n');
  const out = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    const start = line.indexOf('/*');
    if (start >= 0) {
      const end = line.indexOf('*/', start + 2);
      if (end < 0) {
        line = line.slice(0, start);
        inBlock = true;
      } else {
        line = line.slice(0, start) + line.slice(end + 2);
      }
    }
    const slash = line.indexOf('//');
    if (slash >= 0 && line.slice(0, slash).indexOf("'") < 0 && line.slice(0, slash).indexOf('"') < 0) {
      line = line.slice(0, slash);
    }
    if (line.trim()) out.push(line);
  }
  return out.join('\n');
}

/* ==========================================================================
 * HTML 断言辅助
 * ========================================================================== */

/** 顶层评论条数（二级回复带 tg-comment--child，不会被计入）。 */function countTopComments(html) {
  return (String(html).match(/class="tg-comment"/g) || []).length;
}

/** 二级回复条数。 */
function countChildComments(html) {
  return (String(html).match(/tg-comment--child/g) || []).length;
}

/** 取出每条评论 meta 行里的文本节点（[作者, 时间?]）。 */
function commentMetaTexts(html) {
  const out = [];
  const re = /<div class="tg-comment__meta">([\s\S]*?)<\/div>/g;
  let m = re.exec(html);
  while (m) {
    const spans = m[1].match(/<span>[\s\S]*?<\/span>/g) || [];
    out.push(spans.map(function (s) {
      return s.replace(/^<span>/, '').replace(/<\/span>$/, '');
    }));
    m = re.exec(html);
  }
  return out;
}

/** 断言一组评论的时间文案「有内容且不是 1970 / NaN」。 */function assertTimeTexts(html, label) {
  const metas = commentMetaTexts(html);
  ok(metas.length > 0, label + '：没找到任何评论 meta 行');
  metas.forEach(function (spans, i) {
    ok(spans.length >= 2, label + '：第 ' + (i + 1) + ' 条评论没有时间文案（meta 只有 ' + spans.length + ' 个 span）');
    const t = String(spans[1] || '').trim();
    ok(t.length > 0, label + '：第 ' + (i + 1) + ' 条评论时间是空串');
    ok(t.indexOf('1970') < 0, label + '：第 ' + (i + 1) + ' 条评论时间出现 1970（时间戳解析失败）：' + t);
    ok(!/NaN/.test(t), label + '：第 ' + (i + 1) + ' 条评论时间出现 NaN：' + t);
  });
}

/* ==========================================================================
 * 用例
 * ========================================================================== */

async function main() {
  const fixedSource = fs.readFileSync(SRC.circle, 'utf8').replace(/\r\n/g, '\n');
  ok(fixedSource.length > 1000, 'js/circle.js 读取失败或内容异常');

  /* ---------------- 1. 排序参数 ---------------- */
  await CASE('1. 排序参数：getTopicCommentList 的 orderBy 必须落在 ASC/DESC 白名单', async function () {
    // 静态断言：可执行代码里不能再出现 orderBy:'new'，且白名单存在（注释里的踩坑说明不算）。
    const code = stripComments(fixedSource);
    ok(!/orderBy\s*:\s*['"]new['"]/.test(code),
      "js/circle.js 可执行代码里仍出现 orderBy: 'new'（站点会 403 circle_error 参数错误）");
    ok(!/orderBy\s*:\s*['"]['"]/.test(code) && !/orderBy\s*:\s*''/.test(code),
      'js/circle.js 里出现空 orderBy（站点会 403「错误的参数」）');
    ok(/const COMMENT_ORDER = \['ASC', 'DESC'\]/.test(fixedSource),
      "js/circle.js 缺少 COMMENT_ORDER = ['ASC','DESC'] 白名单常量");
    ok(/COMMENT_ORDER\.indexOf\(/.test(fixedSource),
      'COMMENT_ORDER 白名单没有被用于校验（存在常量但未生效）');

    // 运行时断言：真实点击打开详情后，实际发出的参数。
    const h = createHarness(fixedSource, siteResponder(REAL_FIXTURE));
    await h.boot();
    await h.openTopic();
    const params = h.lastCommentParams();
    ok(params, '打开动态详情后没有发出 getTopicCommentList 请求');
    eq(String(params.topicId), String(TOPIC_ID), 'orderBy 用例：topicId');
    eq(Number(params.paged), 1, 'orderBy 用例：paged');
    ok(['ASC', 'DESC'].indexOf(String(params.orderBy)) >= 0,
      'orderBy 不在站点白名单内：actual=' + JSON.stringify(params.orderBy) + '（必须是 ASC 或 DESC）');
    eq(String(params.orderBy), 'DESC', 'orderBy 默认值应为 DESC');
  });

  /* ---------------- 2. 真实 fixture 渲染 ---------------- */
  await CASE('2. 真实 fixture（3 条 / pages=1）：正文·作者·时间全部正确', async function () {
    const h = createHarness(fixedSource, siteResponder(REAL_FIXTURE));
    await h.boot();
    const html = await h.openTopic();

    eq(countTopComments(html), 3, '顶层评论条数');
    REAL_FIXTURE.list.forEach(function (c) {
      ok(html.indexOf(c.comment_content) >= 0,
        '缺少评论正文「' + c.comment_content.slice(0, 12) + '…」');
      ok(html.indexOf(c.comment_author.name) >= 0,
        '缺少作者名「' + c.comment_author.name + '」');
    });
    ok(html.indexOf('上下车那段路可有监控') >= 0, '缺少首条评论正文「上下车那段路可有监控」');
    ok(html.indexOf('止卿尘') >= 0, '缺少首条评论作者「止卿尘」');
    ok(html.indexOf('匿名') < 0, '渲染出了「匿名」，说明 comment_author.name 字段映射没生效');
    assertTimeTexts(html, 'fixture 时间');
    ok(html.indexOf('1970') < 0, '页面出现 1970（正文/时间解析错误）');
    ok(!/NaN/.test(html), '页面出现 NaN');
    ok(html.indexOf('tg-sk') < 0, '评论加载成功后仍残留骨架屏');
    // pages=1，paged=1 → paged < pages 不成立 → 不应出现「加载更多评论」
    ok(html.indexOf('加载更多评论') < 0, 'pages=1 时不应出现「加载更多评论」按钮');

    const pageParam = h.lastCommentParams();
    eq(Number(pageParam.paged), 1, '首次拉取 paged');
  });

  /* ---------------- 3. 无评论 ---------------- */
  await CASE('3. 无评论 {list:[],pages:0} → 「还没有评论」空态，无「加载更多评论」', async function () {
    const h = createHarness(fixedSource, siteResponder({ list: [], pages: 0 }));
    await h.boot();
    const html = await h.openTopic();
    ok(html.indexOf('还没有评论') >= 0, '空评论应渲染「还没有评论」，actual=' + html.slice(0, 200));
    ok(html.indexOf('加载更多评论') < 0, 'pages=0 时不应出现「加载更多评论」');
    ok(html.indexOf('tg-sk') < 0, '空态必须覆盖骨架屏');
    ok(countTopComments(html) === 0, '无评论时不应渲染任何评论行');
  });

  /* ---------------- 4. 403 失败态 + 重试自愈 ---------------- */
  await CASE('4. 403 参数错误 → 可见错误态（中文、无 circle_error、带重新加载按钮）', async function () {
    const h = createHarness(fixedSource, siteResponder(REAL_FIXTURE, { commentMode: '403' }));
    await h.boot();
    const html = await h.openTopic();

    ok(html.indexOf('评论加载失败') >= 0, '#cComments 未变成错误态，actual=' + html.slice(0, 300));
    ok(html.indexOf('tg-sk') < 0, '错误态没有覆盖骨架屏（用户会看到永远转圈的骨架）');
    ok(/[\u4e00-\u9fa5]/.test(html), '错误态文案必须中文可读');
    ok(html.indexOf('circle_error') < 0, '错误态暴露了站点英文 code「circle_error」');
    ok(/data-action="circle-comments-retry"/.test(html), '错误态缺少「重新加载」按钮 data-action="circle-comments-retry"');
    ok(html.indexOf('重新加载') >= 0, '错误态缺少「重新加载」文案');
    eq(countTopComments(html), 0, '403 时不应渲染出评论行');
    ok(h.els.cComments.innerHTML === html, '错误态必须写进 #cComments（详情层的评论容器）');
  });

  /* ---------------- 4b. 重试按钮真的能自愈 ---------------- */
  await CASE('4b. 404→「重新加载」按钮真的走内侧重试链路（点击后重新拉取）', async function () {
    // responder 可切换：第一次 getTopicCommentList 返回 403，之后返回真实数据。
    let fail = true;
    const h = createHarness(fixedSource, function (endpoint, payload) {
      if (endpoint === 'getTopicList') return okResp(REAL_TOPICS);
      if (endpoint === 'getAllCircleData') return okResp({ tags: [], list: [] });
      if (endpoint === 'getTopicCommentList') {
        if (fail) return siteErrResp(403, 'circle_error', '参数错误');
        const orderBy = String((payload && payload.orderBy) || '');
        if (orderBy !== 'ASC' && orderBy !== 'DESC') return siteErrResp(403, 'circle_error', '参数错误');
        return okResp(REAL_FIXTURE);
      }
      return okResp(null);
    });
    await h.boot();
    const errHtml = await h.openTopic();
    ok(errHtml.indexOf('评论加载失败') >= 0, '前置条件失败：首次未进入错误态');
    const callsBefore = h.commentCalls();

    fail = false;
    h.click('circle-comments-retry');
    await settle();
    const html = h.els.cComments.innerHTML;
    ok(h.commentCalls() > callsBefore, '点击「重新加载」没有重新发起 getTopicCommentList');
    eq(countTopComments(html), 3, '重试成功后应渲染 3 条评论');
    ok(html.indexOf('止卿尘') >= 0, '重试成功后应渲染作者「止卿尘」');
    ok(html.indexOf('评论加载失败') < 0, '重试成功后不应残留错误态');
  });

  /* ---------------- 5. 网络异常 ---------------- */
  await CASE('5. fetch reject（网络异常）→ 收敛为错误态，不残留骨架屏', async function () {
    const h = createHarness(fixedSource, siteResponder(REAL_FIXTURE, { commentMode: 'reject' }));
    await h.boot();
    const html = await h.openTopic();
    ok(html.indexOf('评论加载失败') >= 0, '网络异常未收敛为错误态，actual=' + html.slice(0, 300));
    ok(html.indexOf('tg-sk') < 0, '网络异常后仍残留骨架屏');
    ok(html.indexOf('网络') >= 0, '网络异常文案应提示网络问题，actual=' + html.slice(0, 300));
    ok(/data-action="circle-comments-retry"/.test(html), '网络异常错误态缺少重新加载按钮');
    ok(html.indexOf('circle_error') < 0, '网络异常暴露了英文 code');
  });

  /* ---------------- 6. 二级回复只展开一层 ---------------- */
  await CASE('6. 二级回复渲染（.tg-comment--child）且只展开一层', async function () {
    const h = createHarness(fixedSource, siteResponder(COMMENTS_WITH_CHILD));
    await h.boot();
    const html = await h.openTopic();

    ok(html.indexOf('有的，路口那个能拍到') >= 0, '二级回复正文没有渲染出来');
    ok(html.indexOf('夜半三更') >= 0, '二级回复作者没有渲染出来');
    eq(countChildComments(html), 1, 'tg-comment--child 条数（二级回复应恰好 1 条）');
    ok(html.indexOf('这条三级回复不该显示') < 0, '三级回复被渲染了：只应展开一层');
    ok(html.indexOf('不该出现的孙回复') < 0, '三级回复作者被渲染了：只应展开一层');
    eq(countTopComments(html), 1, '顶层评论条数');
  });

  /* ---------------- 7. 反向用例：证明测试能检出 bug ---------------- */
  await CASE('7a. 反向用例：orderBy 改回 \'new\' → 评论拿不到（证明用例 1/2 有检出能力）', async function () {
    const legacy = fixedSource.replace(
      'orderBy: safeOrderBy(openTopic.orderBy)',
      "orderBy: 'new'"
    );
    ok(legacy !== fixedSource, "反向替换未命中：js/circle.js 里找不到 `orderBy: safeOrderBy(openTopic.orderBy)`，实现可能又改过，请同步用例");

    const h = createHarness(legacy, siteResponder(REAL_FIXTURE));
    await h.boot();
    const html = await h.openTopic();
    const params = h.lastCommentParams();
    eq(String(params.orderBy), 'new', '反向用例：旧实现确实传了 new');
    ok(html.indexOf('止卿尘') < 0, '反向用例：传 new 时站点 403，不应渲染出任何评论（若这里有内容说明用例没检出 bug）');
    ok(html.indexOf('上下车那段路可有监控') < 0, '反向用例：传 new 时不应有评论正文');
    eq(countTopComments(html), 0, '反向用例：传 new 时评论条数应为 0');
  });

  await CASE('7b. 反向用例：normalizeComment 改回旧字段名 → 匿名 / 无内容', async function () {
    const legacy = fixedSource
      .replace(
        '    const a = c.comment_author || c.author || c.user || {};',
        '    const a = c.author || c.user || {};'
      )
      .replace(
        "      content: String(c.comment_content || c.content || c.comment || c.text || ''),",
        "      content: String(c.content || c.comment || c.text || ''),"
      );
    ok(legacy !== fixedSource, '反向替换未命中：normalizeComment 的 comment_author / comment_content 映射代码已变化，请同步用例');

    const h = createHarness(legacy, siteResponder(REAL_FIXTURE));
    await h.boot();
    const html = await h.openTopic();
    ok(html.indexOf('止卿尘') < 0, '反向用例：旧字段读取拿不到 comment_author.name（作者名不应出现）');
    ok(html.indexOf('上下车那段路可有监控') < 0, '反向用例：旧字段读取拿不到 comment_content（正文不应出现）');
    ok(html.indexOf('匿名') >= 0 || html.indexOf('还没有评论') >= 0,
      '反向用例：旧映射下应呈现「匿名」或空态（证明字段映射 bug 真实存在）');
  });

  await CASE('7c. 反向用例：时间改回 num(c.date) → 时间文案丢失（证明时间修复真实有效）', async function () {
    const legacy = fixedSource.replace(
      '      time: commentTime(c),',
      '      time: num(c.date || c.time || c.created),'
    );
    ok(legacy !== fixedSource, '反向替换未命中：commentTime 调用已变化，请同步用例');

    const h = createHarness(legacy, siteResponder(REAL_FIXTURE));
    await h.boot();
    const html = await h.openTopic();
    ok(html.indexOf('止卿尘') >= 0, '反向用例前置条件不成立：作者名应仍能渲染');
    const metas = commentMetaTexts(html);
    ok(metas.length > 0, '反向用例：没渲染出评论');
    const withTime = metas.filter(function (s) { return s.length >= 2 && String(s[1] || '').trim(); });
    eq(withTime.length, 0, '反向用例：旧时间映射（num(c.date)，date 是 HTML 片段）应完全拿不到时间文案');
  });

  /* ---------------- 8. 三处一致性 ---------------- */
  await CASE('8. 三处 circle.js 一致性 + node --check + js/ 无 0 字节文件', async function () {
    const hashes = CIRCLE_COPIES.map(function (p) {
      ok(fs.existsSync(p), '缺少文件：' + p);
      const buf = fs.readFileSync(p);
      ok(buf.length > 0, '文件为空（0 字节）：' + p);
      return { file: path.relative(ROOT, p), sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length };
    });
    const base = hashes[0].sha256;
    hashes.forEach(function (h) {
      eq(h.sha256, base, 'sha256 不一致：' + h.file + '（size=' + h.size + '）');
    });
    // 语法检查：三份都必须 node --check 通过
    CIRCLE_COPIES.forEach(function (p) {
      try {
        execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
      } catch (err) {
        const out = (err.stderr || err.stdout || Buffer.from('')).toString();
        throw new Error('node --check 失败：' + path.relative(ROOT, p) + '\n' + out.split('\n').slice(0, 6).join('\n'));
      }
    });
    // js/ 下不允许有 0 字节文件（历史上曾出现被截断的空脚本）
    const zero = fs.readdirSync(path.join(ROOT, 'js')).filter(function (f) {
      return fs.statSync(path.join(ROOT, 'js', f)).isFile() && fs.statSync(path.join(ROOT, 'js', f)).size === 0;
    });
    eq(zero.join(','), '', 'js/ 下存在 0 字节文件');
    console.log('      sha256(circle.js x3) = ' + base);
  });

  /* ---------------- 汇总 ---------------- */
  const cases = results.filter(function (r) { return r.name; });
  const failed = cases.filter(function (r) { return !r.ok; });
  console.log('');
  console.log('SUMMARY: ' + (cases.length - failed.length) + '/' + cases.length + ' cases passed');
  if (failed.length) {
    console.log('CIRCLE_COMMENT_CHECK: FAIL');
    failed.forEach(function (r) { console.log('  - ' + r.name); });
    process.exit(1);
  }
  console.log('CIRCLE_COMMENT_CHECK: PASS');
  process.exit(0);
}

main().catch(function (err) {
  console.error('CIRCLE_COMMENT_CHECK: FAIL (harness error)');
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
