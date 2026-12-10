#!/usr/bin/env node
/**
 * circle_comments_check.js — 真机 bug「灵异圈的评论打不开」的回归测试。
 *
 * 用 Node + vm 加载真实 js/api.js 与 js/circle.js，模拟三层链路：
 *   站点 getTopicCommentList（orderBy 只认 ASC/DESC，其余 403 circle_error）
 *     → Kotlin 代理 {ok,status,data}
 *     → api.js normalizeCall → envelope
 *     → circle.js loadComments / normalizeComment / renderComments
 *
 * 用例（数据均取自 2026-12-10 线上实测）：
 *   A. 正常：orderBy 传 DESC，真实响应 {list:[...],pages:1} → 名字/内容/时间/二级回复全部正确。
 *   B. 空评论：{list:[],pages:0} → 空态，且不出现「加载更多评论」。
 *   C. 失败：orderBy 非法 → 403 → 必须渲染可见错误态，且骨架屏被覆盖。
 *   D. 反证：把 orderBy 换回 'new' → 与线上一致地 403，评论停在骨架屏（证明 bug 与修复真实有效）。
 *   E. 反证：把 normalizeComment 换回旧字段读取 → 匿名 + 空内容（证明字段映射 bug 真实存在）。
 *
 * 用法：node tests/circle_comments_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const API = path.join(ROOT, 'js', 'api.js');
const CIRCLE = path.join(ROOT, 'js', 'circle.js');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'circle_comments_real.json');

/** 线上实测样本：topicId=131334 的真实返回（含一条主评论，child_comments 为空）。 */
const REAL_COMMENTS = [{
  floor: 3,
  comment_ID: '101602',
  comment_content: '上下车那段路可有监控',
  comment_author: {
    id: '1774',
    name: '止卿尘',
    avatar: 'https://cdn.talkghost.com/uploads/2026/09/2026092805471089.webp',
    avatar_webp: 'https://cdn.talkghost.com/uploads/2026/09/2026092805471089.webp',
    link: 'https://www.talkghost.com/u/1774'
  },
  parent: '0',
  __date: '2026-12-06 08:55:37',
  _date: '12月6日',
  date: '<time class="b2timeago" datetime="2026-12-06 08:55:37">12月6日</time>',
  child_comments: { list: [], count: 0, paged: 1, pages: 1, locked: false },
  status: 'approved',
  can_edit: false,
  vote: 0
}];

/** 带二级回复的样本（同名结构，child_comments.list 有一条回复）。 */
const REAL_COMMENTS_WITH_CHILD = [{
  floor: 3,
  comment_ID: '101602',
  comment_content: '上下车那段路可有监控',
  comment_author: { id: '1774', name: '止卿尘', avatar: 'https://cdn.example.com/a.webp' },
  parent: '0',
  __date: '2026-12-06 08:55:37',
  _date: '12月6日',
  date: '<time datetime="2026-12-06 08:55:37">12月6日</time>',
  child_comments: {
    list: [{
      comment_ID: '101603',
      comment_content: '有的，路口那个能拍到',
      comment_author: { id: '2001', name: '夜半三更', avatar: '' },
      parent: '101602',
      __date: '2026-12-06 09:10:02',
      _date: '12月6日',
      date: '<time datetime="2026-12-06 09:10:02">12月6日</time>',
      child_comments: { list: [], count: 0, paged: 1, pages: 1 }
    }],
    count: 1,
    paged: 1,
    pages: 1
  }
}];

/** 动态列表样本（打开详情需要先有 feed.list[index]）。 */
const REAL_TOPICS = {
  pages: 1,
  data: [{
    topic_id: 131334,
    title: '半夜路过老家属院',
    content: '夜里十二点从老院门口过，听见有人喊我小名。',
    data: { type: 'say' },
    meta: { ctime: '2026-12-02T16:23:16+08:00', comment: 3, vote: { up: 2, isset_up: false } },
    author: { id: '1774', name: '止卿尘', avatar: 'https://cdn.example.com/a.webp' },
    circle: { id: 219, name: '灵异' }
  }]
};

/** 代理 normalizeCallResult 的 HTTP 响应体：{ok,status,data}。 */
function proxyBody(data) {
  return { ok: true, status: 200, data: data };
}

/**
 * 站点返回非 200 时，代理把它归一成 {ok:false, status:站点状态, data:站点 payload}，
 * api.js normalizeCall 才会把它变成失败信封（res.ok === false）。
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
function siteError(status, code, message) {
  return { ok: false, status: status, data: { code: code, message: message, data: { status: status } } };
}

/**
 * 构造沙箱，加载真实 api.js + 指定 circle.js 源码。
 * @param {string} circleSource 要加载的 circle.js 源码
 * @param {function(string,Object):Object} responder (endpoint, params) → 代理响应体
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
  ['circleBar', 'circleBody', 'cComments', 'cReplyInput', 'layer'].forEach(function (id) {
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
    Set: Set,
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
      calls.push({ endpoint: endpoint, params: payload });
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

  // 对齐 js/core.js 的 U.num：非法值返回 null 而非 0。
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
      avatar: function (name, url, sizeCls) {
        return '<span class="tg-avatar ' + sizeCls + '" data-name="' + name + '" data-src="' + (url || '') + '"></span>';
      },
      skeleton: function (kind) { return '<div class="tg-skeleton" data-kind="' + kind + '"></div>'; },
      empty: function (o) {
        const opt = o || {};
        let action = '';
        if (opt.action) {
          action = '<button class="tg-btn" data-action="' + opt.action.action + '">' + opt.action.label + '</button>';
        }
        return '<div class="tg-empty" data-title="' + String(opt.title || '') + '">' +
          '<div class="tg-empty__title">' + String(opt.title || '') + '</div>' +
          '<div class="tg-empty__desc">' + String(opt.desc || '') + '</div>' +
          action + '</div>';
      },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      layer: function () { return els.layer; }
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
  return { TG: TG, els: els, toasts: toasts, calls: calls };
}

/** 等待 Promise 微任务链走完。 */
function settle() {
  let p = Promise.resolve();
  for (let i = 0; i < 60; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/**
 * 站点侧真实约束：orderBy 只认 ASC / DESC，其余值一律 403 circle_error。
 * @param {Array<Object>} list 评论原始列表
 * @param {number} pages
 */
function siteCommentResponder(list, pages) {
  return function (endpoint, payload) {
    if (endpoint === 'getTopicList') return proxyBody(REAL_TOPICS);
    if (endpoint === 'getAllCircleData') return proxyBody({ list: [] });
    if (endpoint === 'getTopicCommentList') {
      const orderBy = String(payload.orderBy || '');
      if (orderBy !== 'ASC' && orderBy !== 'DESC') {
        return siteError(403, 'circle_error', '参数错误');
      }
      return proxyBody({ list: list, pages: pages });
    }
    return proxyBody(null);
  };
}

/** 打开第 1 条动态的详情（等价于用户点评论按钮）。 */
async function openFirstTopic(h) {
  h.TG.circle.mount(h.els.circleBody);
  await settle();
  h.TG.circle.openTopic(131334, 0);
  await settle();
  return h.els.cComments.innerHTML;
}

/** 从 fetch 记录里取出评论接口实际发出的参数。 */
function commentCallParams(h) {
  for (let i = h.calls.length - 1; i >= 0; i -= 1) {
    if (h.calls[i].endpoint === 'getTopicCommentList') return h.calls[i].params;
  }
  return null;
}

async function run() {
  // Windows 检出可能带 CRLF：统一成 LF，字符串级反证替换才能命中。
  const fixedSource = fs.readFileSync(CIRCLE, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(fixedSource.length > 1000, 'circle.js 源码读取失败');

  /* ---------------- Case A：线上真实响应（tests/fixtures/circle_comments_real.json） ---------------- */
  {
    const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    assert.ok(Array.isArray(fixture.list) && fixture.list.length >= 2, 'CaseA：真实样本应有至少 2 条评论');
    const h = createHarness(fixedSource, siteCommentResponder(fixture.list, fixture.pages));
    const html = await openFirstTopic(h);
    const params = commentCallParams(h);
    assert.strictEqual(params.orderBy, 'DESC', 'CaseA：orderBy 必须传站点认识的 DESC');
    assert.strictEqual((html.match(/class="tg-comment"/g) || []).length, fixture.list.length,
      'CaseA：应渲染 ' + fixture.list.length + ' 条主评论，实际 html=' + html.slice(0, 400));
    fixture.list.forEach(function (c) {
      assert.ok(html.indexOf(c.comment_author.name) >= 0, 'CaseA：应渲染真实作者「' + c.comment_author.name + '」');
      assert.ok(html.indexOf(c.comment_content.slice(0, 12)) >= 0, 'CaseA：应渲染真实内容片段');
      assert.ok(html.indexOf(c.comment_author.avatar) >= 0, 'CaseA：应使用真实头像 URL');
    });
    assert.ok(html.indexOf('tg-skeleton') < 0, 'CaseA2：成功后不应残留骨架屏');
    assert.ok(html.indexOf('1970') < 0, 'CaseA2：时间不应解析成 1970');
    assert.ok(!/NaN/.test(html), 'CaseA2：时间不应出现 NaN');
    assert.ok(html.indexOf('加载更多评论') < 0, 'CaseA2：pages=1 时不应显示加载更多');
    assert.ok(html.indexOf('分钟前') >= 0 || html.indexOf('天前') >= 0 || html.indexOf('月') >= 0,
      'CaseA：__date 应能解析成可读相对时间');
  }

  /* ---------------- Case A2：二级回复（child_comments.list） ---------------- */
  {
    const h = createHarness(fixedSource, siteCommentResponder(REAL_COMMENTS_WITH_CHILD, 1));
    const html = await openFirstTopic(h);
    const params = commentCallParams(h);
    assert.ok(params, 'CaseA2：应发出 getTopicCommentList 请求');
    assert.strictEqual(params.topicId, 131334, 'CaseA2：topicId 应为 131334');
    assert.strictEqual(params.paged, 1, 'CaseA2：paged 应为 1');
    assert.strictEqual(params.orderBy, 'DESC', 'CaseA2：orderBy 必须传站点认识的 DESC，实际=' + params.orderBy);
    assert.ok(html.indexOf('止卿尘') >= 0, 'CaseA2：主评论作者应为「止卿尘」，实际=' + html.slice(0, 400));
    assert.ok(html.indexOf('上下车那段路可有监控') >= 0, 'CaseA2：主评论内容应来自 comment_content');
    assert.ok(html.indexOf('tg-skeleton') < 0, 'CaseA2：成功后不应残留骨架屏');
    assert.ok(html.indexOf('1970') < 0, 'CaseA2：时间不应解析成 1970');
    assert.ok(!/NaN/.test(html), 'CaseA2：时间不应出现 NaN');
    // 二级回复：名字 + 内容 + tg-comment--child
    assert.ok(html.indexOf('夜半三更') >= 0, 'CaseA2：二级回复作者应为「夜半三更」');
    assert.ok(html.indexOf('有的，路口那个能拍到') >= 0, 'CaseA2：二级回复内容应来自 child_comments.list');
    assert.ok(html.indexOf('tg-comment--child') >= 0, 'CaseA2：二级回复应带 tg-comment--child 类');
    // pages=1 → 不显示加载更多
    assert.ok(html.indexOf('加载更多评论') < 0, 'CaseA2：pages=1 时不应显示加载更多');
  }

  /* ---------------- Case B：站点无评论 {list:[],pages:0} ---------------- */
  {
    const h = createHarness(fixedSource, siteCommentResponder([], 0));
    const html = await openFirstTopic(h);
    assert.ok(html.indexOf('还没有评论') >= 0, 'CaseB：应先显示空态，实际=' + html.slice(0, 300));
    assert.ok(html.indexOf('加载更多评论') < 0, 'CaseB：pages=0 时不能显示加载更多');
    assert.ok(html.indexOf('tg-skeleton') < 0, 'CaseB：空态必须覆盖骨架屏');
  }

  /* ---------------- Case C：站点拒绝本次请求（403）→ 必须渲染错误态 ---------------- */
  {
    // 站点侧无条件 403（等价于参数被拒 / 无权限），验证失败分支不再静默。
    const reject = function (endpoint) {
      if (endpoint === 'getTopicList') return proxyBody(REAL_TOPICS);
      if (endpoint === 'getAllCircleData') return proxyBody({ list: [] });
      if (endpoint === 'getTopicCommentList') {
        return siteError(403, 'circle_error', '参数错误');
      }
      return proxyBody(null);
    };
    const h = createHarness(fixedSource, reject);
    const html = await openFirstTopic(h);
    assert.ok(html.indexOf('评论加载失败') >= 0, 'CaseC：403 必须渲染可见错误态，实际=' + html.slice(0, 300));
    assert.ok(html.indexOf('tg-skeleton') < 0, 'CaseC：错误态必须覆盖骨架屏');
    assert.ok(html.indexOf('circle-comments-retry') >= 0, 'CaseC：错误态应提供「重新加载」');
    // 403 不暴露站点原始英文/晦涩文案
    assert.ok(html.indexOf('circle_error') < 0, 'CaseC：不应把站点原始 code 抛给用户');
    assert.ok(html.indexOf('参数错误') < 0, 'CaseC：403 时不应直接展示「参数错误」这种晦涩文案');
    assert.strictEqual(h.toasts.length, 0, 'CaseC：首次加载失败用错误态，不需要额外 toast');
  }

  /* ---------------- Case C2：排序默认值必须落在站点白名单内 ---------------- */
  {
    const badDefault = fixedSource.replace(
      "const COMMENT_ORDER_DEFAULT = 'DESC';",
      "const COMMENT_ORDER_DEFAULT = 'new';"
    );
    assert.notStrictEqual(badDefault, fixedSource, 'CaseC2：反证替换必须命中');
    const h = createHarness(badDefault, siteCommentResponder(REAL_COMMENTS, 1));
    await openFirstTopic(h);
    const params = commentCallParams(h);
    assert.strictEqual(params.orderBy, 'new', 'CaseC2：默认值若写成 new 会真的发给站点（线上 403）');
  }

  /* ---------------- Case D：反证旧 orderBy:'new' → 评论拿不到（线上 403） ---------------- */
  {
    const legacy = fixedSource.replace(
      'orderBy: safeOrderBy(openTopic.orderBy)',
      "orderBy: 'new'"
    );
    assert.notStrictEqual(legacy, fixedSource, 'CaseD：反证替换必须命中');
    const h = createHarness(legacy, siteCommentResponder(REAL_COMMENTS, 1));
    const html = await openFirstTopic(h);
    const params = commentCallParams(h);
    assert.strictEqual(params.orderBy, 'new', 'CaseD：旧逻辑确实传了 new（线上实测 403）');
    assert.ok(html.indexOf('止卿尘') < 0, 'CaseD：传 new 时站点 403，一条评论都拿不到');
    // 纵深防御：即使 orderBy 枚举将来又被改坏，失败也必须落成可见错误态而不是无限骨架屏。
    assert.ok(html.indexOf('tg-skeleton') < 0, 'CaseD：失败必须收敛为可见状态，不能停在骨架屏');
    assert.ok(html.indexOf('评论加载失败') >= 0, 'CaseD：失败应收敛为错误态');
  }

  /* ---------------- Case E：反证旧字段读取 → 匿名 + 空内容 ---------------- */
  {
    const legacy = fixedSource
      .replace(
        "content: String(c.comment_content || c.content || c.comment || c.text || ''),",
        "content: String(c.content || c.comment || c.text || ''),"
      )
      .replace(
        'const a = c.comment_author || c.author || c.user || {};',
        'const a = c.author || c.user || {};'
      )
      .replace('time: commentTime(c),', 'time: num(c.date || c.time || c.created),');
    assert.notStrictEqual(legacy, fixedSource, 'CaseE：反证替换必须命中');
    const h = createHarness(legacy, siteCommentResponder(REAL_COMMENTS, 1));
    const html = await openFirstTopic(h);
    assert.ok(html.indexOf('止卿尘') < 0, 'CaseE：旧映射读不到 comment_author.name（匿名）');
    assert.ok(html.indexOf('上下车那段路可有监控') < 0, 'CaseE：旧映射读不到 comment_content（空内容）');
  }

  console.log('[circle_comments_check] PASS — 7 组用例全部通过');
}

run().catch(function (err) {
  console.error('[circle_comments_check] FAIL —', err && err.message ? err.message : err);
  if (err && err.stack) console.error(err.stack);
  process.exit(1);
});
