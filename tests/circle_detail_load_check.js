#!/usr/bin/env node
/**
 * circle_detail_load_check.js — 真机 bug「详情页显示匿名 / (无正文) / undefined」+
 * 「字符串 topic_id 被清零串帖」+「发完评论列表不刷新」的回归测试。
 *
 * 三个真实根因（2026-12-10 主理人实测确认）：
 *   B. openTopicDetail 只用 feed.list[index] 兜底，无索引的入口（作者页 / 相关故事）
 *      从不调用 getDataByTopicId，title/content/author/vote/comment_count 全是 undefined。
 *      详情接口参数名必须是 `topic_id`（传 topicId 站点返回空数组 []）。
 *   C. normalizeTopic 里 `topic_id: num(t.topic_id)` 会把非数字 ID（如 b2ad129437p1i0）
 *      清成 0，而站点对 topicId=0 不报错、返回**别的动态**的评论（串帖）。
 *   D. submitReply 成功后 loadComments(true) 可能被「同一动态在途请求」去重挡掉，
 *      新评论不会立即出现。
 *
 * 用例：
 *   1. 无索引打开详情 → 一定发起 getDataByTopicId，参数名是 topic_id，且渲染无 undefined。
 *   2. 详情接口失败（空数组）→ 降级文案，评论仍然加载，仍无 undefined / 空白。
 *   3. 字符串 topic_id 不被清零：动态流 data-id 保留原串，详情与评论请求都用原串。
 *   4. 索引导错（指向别的动态）时不复用错卡片，避免串帖。
 *   5. 提交评论后首屏在途也要强制重拉第一页，并在旧响应回来后仍然渲染新评论。
 *   6. 静态反证：可执行代码里不得再出现 `topic_id: num(...)` / `topicId: num(...)`。
 *
 * 用法：node tests/circle_detail_load_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const API = path.join(ROOT, 'js', 'api.js');
const CIRCLE = path.join(ROOT, 'js', 'circle.js');

/* ==========================================================================
 * 线上实测样本
 * ========================================================================== */

/** 动态流样本：第一条是非数字 ID（站点真实存在），第二条是数字 ID。 */
const REAL_TOPICS = {
  pages: 1,
  data: [
    {
      topic_id: 'b2ad129437p1i0',
      title: '串帖样本',
      content: '这条动态的 ID 是字符串',
      data: { type: 'say' },
      meta: { ctime: '2026-11-30T10:00:00+08:00', comment: 2, vote: { up: 1, isset_up: false } },
      author: { id: '1774', name: '猫廿叁', avatar: 'https://cdn.example.com/a.webp' },
      circle: { id: 219, name: '灵异' }
    },
    {
      topic_id: 131334,
      title: '数字 ID 的动态',
      content: '这条动态的 ID 是数字',
      data: { type: 'say' },
      meta: { ctime: '2026-12-02T16:23:16+08:00', comment: 0, vote: { up: 0 } },
      author: { id: '2001', name: '止卿尘', avatar: '' },
      circle: { id: 219, name: '灵异' }
    }
  ]
};

/** getDataByTopicId 的线上真实结构（含 meta / attachment）。 */
const DETAIL_BY_ID = {
  b2ad129437p1i0: {
    topic_id: 'b2ad129437p1i0',
    date: '2026-12-02 16:23:16',
    title: '半夜路过老家属院',
    content: '夜里十二点从老院门口过，听见有人喊我小名。',
    author: { id: '1774', name: '止卿尘', avatar: 'https://cdn.example.com/a.webp' },
    meta: { ctime: '2026-12-02T16:23:16+08:00', comment: 12, vote: { up: 5, isset_up: false } },
    attachment: { image: '' }
  },
  131334: {
    topic_id: 131334,
    date: '2026-12-02 16:23:16',
    title: '数字 ID 的详情',
    content: '数字 ID 的正文内容。',
    author: { id: '2001', name: '夜半三更', avatar: '' },
    meta: { ctime: '2026-12-02T16:23:16+08:00', comment: 3, vote: { up: 2 } }
  }
};

/** 评论样本（第一次拉取）。 */
const COMMENTS_1 = [{
  comment_ID: '101602',
  comment_content: '上下车那段路可有监控',
  comment_author: { id: '1774', name: '止卿尘', avatar: '' },
  parent: '0',
  __date: '2026-12-06 08:55:37'
}];

/** 评论样本（提交成功后再拉取：多出自己刚发的那条）。 */
const COMMENTS_2 = COMMENTS_1.concat([{
  comment_ID: '101699',
  comment_content: '这条是刚提交的评论',
  comment_author: { id: '3001', name: '我', avatar: '' },
  parent: '0',
  __date: '2026-12-07 10:00:00'
}]);

/* ==========================================================================
 * 沙箱
 * ========================================================================== */

/** 代理成功响应体：{ok:true,status:200,data}。 */
function okBody(data) {
  return { ok: true, status: 200, data: data };
}

/**
 * 构造沙箱：加载真实 js/api.js + 指定 circle.js 源码。
 * @param {string} circleSource 待测 circle.js 源码
 * @param {function(string,Object):Object} responder (endpoint, params) → 代理响应体
 * @param {{delay?:Object}} [opts] delay: {endpoint: 前 N 次该 endpoint 的请求挂起}
 */
function createHarness(circleSource, responder, opts) {
  const o = opts || {};
  const delays = Object.assign({}, o.delay || {});
  const pending = [];
  const calls = [];
  const toasts = [];
  const handlers = {};

  const els = {};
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
      classList: { contains: function () { return false; }, add: function () {}, remove: function () {}, toggle: function () {} }
    };
  }
  ['circleBar', 'circleBody', 'cComments', 'cReplyInput', 'layer'].forEach(function (id) {
    els[id] = makeEl(id);
  });

  function mkResp(body) {
    return {
      status: 200,
      ok: true,
      text: function () { return Promise.resolve(JSON.stringify(body)); },
      headers: { get: function () { return ''; } }
    };
  }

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
    isFinite: isFinite,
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
      const left = Number(delays[endpoint]) || 0;
      if (left > 0) {
        delays[endpoint] = left - 1;
        return new Promise(function (resolve) {
          pending.push({
            endpoint: endpoint,
            payload: payload,
            release: function () { resolve(mkResp(responder(endpoint, payload))); }
          });
        });
      }
      return Promise.resolve(mkResp(responder(endpoint, payload)));
    }
  };
  sandbox.window = sandbox;
  sandbox.document = {
    getElementById: function (id) { return els[id] || null; },
    // submitReply 里的「发送中」按钮：本用例不关心，返回 null 即可（代码已做 btn 判空）
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    addEventListener: function () {}
  };

  // 对齐 js/core.js 的 U.num：非法值返回 null。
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
      on: function (action, fn) { handlers[action] = fn; },
      avatar: function (name, url, sizeCls) {
        return '<span class="tg-avatar ' + (sizeCls || '') + '" data-name="' + name + '" data-src="' + (url || '') + '"></span>';
      },
      skeleton: function (kind) { return '<div class="tg-skeleton" data-kind="' + kind + '"></div>'; },
      empty: function (opt) {
        const x = opt || {};
        let action = '';
        if (x.action) action = '<button data-action="' + x.action.action + '">' + x.action.label + '</button>';
        return '<div class="tg-empty"><div class="tg-empty__title">' + String(x.title || '') +
          '</div><div class="tg-empty__desc">' + String(x.desc || '') + '</div>' + action + '</div>';
      },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      layer: function () { return els.layer; }
    },
    state: {
      get: function () { return { ok: true, user: { id: 1, name: '测试用户' } }; },
      set: function () {}
    },
    toast: function (msg, kind) { toasts.push({ msg: String(msg), kind: kind || '' }); }
  };
  sandbox.TG = TG;
  sandbox.window.TG = TG;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(API, 'utf8'), sandbox, { filename: API });
  vm.runInContext(circleSource, sandbox, { filename: CIRCLE });

  return {
    TG: TG,
    els: els,
    calls: calls,
    toasts: toasts,
    handlers: handlers,
    pending: pending,
    /** 触发某个 data-action 处理器（等价于用户点击）。 */
    fire: function (action) { if (handlers[action]) handlers[action](makeEl('target')); },
    /** 释放最早的挂起请求。 */
    releaseOne: function () {
      const item = pending.shift();
      if (item) item.release();
      return !!item;
    }
  };
}

/** 等待 vm 内 Promise 链走完。 */
function settle(rounds) {
  let p = Promise.resolve();
  const n = rounds || 80;
  for (let i = 0; i < n; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/** 取指定 endpoint 的所有请求。 */
function callsTo(h, endpoint) {
  return h.calls.filter(function (c) { return c.endpoint === endpoint; });
}

/** 取指定 endpoint 的最后一个请求。 */
function lastCall(h, endpoint) {
  const list = callsTo(h, endpoint);
  return list.length ? list[list.length - 1] : null;
}

/* ==========================================================================
 * 断言
 * ========================================================================== */

let failures = 0;
function ok(cond, msg) {
  if (cond) return;
  failures += 1;
  console.error('      · ' + msg);
  throw new Error(msg);
}
function eq(actual, expected, msg) {
  ok(actual === expected, msg + '：expected=' + JSON.stringify(expected) + '，actual=' + JSON.stringify(actual));
}

/** 渲染层卫生：绝不出现 undefined / NaN。 */
function assertClean(html, label) {
  ok(String(html).indexOf('undefined') < 0, label + '：渲染结果出现 undefined：' + String(html).slice(0, 400));
  ok(!/\bNaN\b/.test(String(html)), label + '：渲染结果出现 NaN');
}

/* ==========================================================================
 * 用例
 * ========================================================================== */

async function run() {
  const fixedSource = fs.readFileSync(CIRCLE, 'utf8').replace(/\r\n/g, '\n');
  ok(fixedSource.length > 1000, 'circle.js 源码读取失败');

  /** 标准站点 responder：动态流 / 圈子 / 详情 / 评论全都有真实数据。 */
  function defaultResponder() {
    return function (endpoint, params) {
      if (endpoint === 'getTopicList') return okBody(REAL_TOPICS);
      if (endpoint === 'getAllCircleData') return okBody({ tags: [], list: [] });
      if (endpoint === 'getDataByTopicId') {
        const id = String((params && params.topic_id) === undefined ? '' : params.topic_id);
        // 参数名传错（topicId）时站点返回空数组，这里如实模拟
        if (!(params && params.topic_id !== undefined)) return okBody([]);
        return okBody(DETAIL_BY_ID[id] || []);
      }
      if (endpoint === 'getTopicCommentList') return okBody({ list: COMMENTS_1, pages: 1 });
      if (endpoint === 'commentSubmit') return okBody(true);
      return okBody(null);
    };
  }

  /* ---------------- 1. 无索引打开详情：必须拉 getDataByTopicId（参数名 topic_id） ---------------- */
  {
    const h = createHarness(fixedSource, defaultResponder());
    // 完全不 mount：feed.list 为空，等价于「从作者页 / 相关故事进入」没有索引的场景
    h.TG.circle.openTopic('b2ad129437p1i0');
    await settle();

    const detailCalls = callsTo(h, 'getDataByTopicId');
    eq(detailCalls.length, 1, 'Case1：无索引打开详情必须发起 getDataByTopicId');
    eq(detailCalls[0].params.topic_id, 'b2ad129437p1i0', 'Case1：详情参数名必须是 topic_id 且保留原始 ID');
    ok(detailCalls[0].params.topicId === undefined,
      'Case1：不能传 topicId（站点对该参数名返回空数组 []），actual=' + JSON.stringify(detailCalls[0].params));

    const html = h.els.layer.innerHTML;
    assertClean(html, 'Case1');
    ok(html.indexOf('半夜路过老家属院') >= 0, 'Case1：详情标题应来自 getDataByTopicId，actual=' + html.slice(0, 400));
    ok(html.indexOf('夜里十二点从老院门口过') >= 0, 'Case1：详情正文应来自 getDataByTopicId');
    ok(html.indexOf('止卿尘') >= 0, 'Case1：详情作者应来自 getDataByTopicId');
    ok(html.indexOf('12 条评论') >= 0, 'Case1：评论数应来自详情 meta.comment（渲染 12 条评论）');
    ok(html.indexOf('匿名') < 0, 'Case1：不应出现「匿名」（作者字段已补全）');
    ok(html.indexOf('无正文') < 0, 'Case1：不应出现「（无正文）」（正文已补全）');

    const commentCall = lastCall(h, 'getTopicCommentList');
    ok(commentCall, 'Case1：补完详情后应继续拉评论');
    eq(commentCall.params.topicId, 'b2ad129437p1i0', 'Case1：评论 topicId 必须与传入的原始 ID 完全一致');
    ok(h.els.cComments.innerHTML.indexOf('上下车那段路可有监控') >= 0, 'Case1：评论应正常渲染');
  }

  /* ---------------- 2. 详情接口失败：降级可读文案，评论仍加载 ---------------- */
  {
    const h = createHarness(fixedSource, function (endpoint) {
      if (endpoint === 'getTopicList') return okBody(REAL_TOPICS);
      if (endpoint === 'getAllCircleData') return okBody({ tags: [], list: [] });
      // 站点拒绝 / 参数名不对：返回空数组
      if (endpoint === 'getDataByTopicId') return okBody([]);
      if (endpoint === 'getTopicCommentList') return okBody({ list: COMMENTS_1, pages: 1 });
      return okBody(null);
    });
    h.TG.circle.openTopic('131334');
    await settle();

    const html = h.els.layer.innerHTML;
    assertClean(html, 'Case2');
    ok(html.indexOf('动态详情暂时加载不出来') >= 0, 'Case2：详情失败要给出可读降级文案，actual=' + html.slice(0, 400));
    ok(html.indexOf('（无正文）') < 0, 'Case2：详情失败不应伪装成「（无正文）」');
    ok(html.indexOf('条评论') >= 0, 'Case2：评论数区域必须有文案（不能是 undefined）');
    ok(h.els.cComments.innerHTML.indexOf('上下车那段路可有监控') >= 0, 'Case2：详情失败也不能阻断评论加载');
  }

  /* ---------------- 3. 字符串 topic_id 不被清零 ---------------- */
  {
    const h = createHarness(fixedSource, defaultResponder());
    h.TG.circle.mount(h.els.circleBody);
    await settle();

    const feedHTML = h.els.circleBody.innerHTML;
    ok(feedHTML.indexOf('data-id="b2ad129437p1i0"') >= 0,
      'Case3：动态流的 data-id 必须是原始字符串 ID，actual=' + feedHTML.slice(0, 400));
    ok(feedHTML.indexOf('data-id="0"') < 0, 'Case3：字符串 ID 绝不能被打成 0（会串帖）');
    ok(feedHTML.indexOf('data-id="131334"') >= 0, 'Case3：数字 ID 仍应正常渲染');

    h.TG.circle.openTopic('b2ad129437p1i0', 0);
    await settle();
    const detailCall = lastCall(h, 'getDataByTopicId');
    eq(String(detailCall.params.topic_id), 'b2ad129437p1i0', 'Case3：详情请求的 topic_id 不能被清零');
    const commentCall = lastCall(h, 'getTopicCommentList');
    eq(String(commentCall.params.topicId), 'b2ad129437p1i0', 'Case3：评论请求的 topicId 不能被清零');
    ok(String(commentCall.params.topicId) !== '0', 'Case3：绝不能向站点请求 topicId=0（站点会返回别的动态的评论）');
  }

  /* ---------------- 4. 索引导错（指向别的动态）时不复用错卡片 ---------------- */
  {
    const h = createHarness(fixedSource, defaultResponder());
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    // 列表下标 0 是 b2ad129437p1i0，却要求打开 131334：不比对 ID 就会把别人的正文显示出来
    h.TG.circle.openTopic(131334, 0);
    await settle();

    const html = h.els.layer.innerHTML;
    assertClean(html, 'Case4');
    ok(html.indexOf('串帖样本') < 0, 'Case4：索引导错时不能复用别的动态的标题（串帖）');
    ok(html.indexOf('这条动态的 ID 是字符串') < 0, 'Case4：索引导错时不能复用别的动态的正文（串帖）');
    ok(html.indexOf('数字 ID 的详情') >= 0, 'Case4：应渲染详情接口返回的正确标题，actual=' + html.slice(0, 400));

    const commentCall = lastCall(h, 'getTopicCommentList');
    eq(String(commentCall.params.topicId), '131334', 'Case4：评论请求应针对真正打开的动态');
  }

  /* ---------------- 5. 提交评论后首屏在途也要强制重拉 ---------------- */
  {
    let commentRound = 0;
    const h = createHarness(fixedSource, function (endpoint) {
      if (endpoint === 'getTopicList') return okBody(REAL_TOPICS);
      if (endpoint === 'getAllCircleData') return okBody({ tags: [], list: [] });
      if (endpoint === 'getDataByTopicId') return okBody(DETAIL_BY_ID['131334']);
      if (endpoint === 'getTopicCommentList') {
        commentRound += 1;
        return okBody({ list: commentRound <= 1 ? COMMENTS_1 : COMMENTS_2, pages: 1 });
      }
      if (endpoint === 'commentSubmit') return okBody(true);
      return okBody(null);
    }, { delay: { getTopicCommentList: 2 } });

    h.TG.circle.bind();
    h.TG.circle.openTopic(131334, 1);
    await settle(30);

    // 首次评论请求仍挂在网络上（pending），此时列表 locked 被占住
    eq(callsTo(h, 'getTopicCommentList').length, 1, 'Case5：前置条件——首次评论请求应在途');
    h.els.cReplyInput.value = '这条是刚提交的评论';
    h.fire('circle-reply');
    await settle(30);

    eq(callsTo(h, 'commentSubmit').length, 1, 'Case5：应发出 commentSubmit');
    eq(callsTo(h, 'getTopicCommentList').length, 2,
      'Case5：提交成功后必须无条件重拉评论（不能被上一次在途请求去重挡掉）');
    const second = callsTo(h, 'getTopicCommentList')[1];
    eq(Number(second.params.paged), 1, 'Case5：提交后重拉必须从第一页开始');

    // 先放回「旧请求」，再放回「新请求」：旧响应必须被丢弃，不能覆盖新列表
    ok(h.releaseOne(), 'Case5：应能释放首次挂起的评论请求');
    await settle(30);
    ok(h.releaseOne(), 'Case5：应能释放提交后的评论请求');
    await settle(40);

    const html = h.els.cComments.innerHTML;
    assertClean(html, 'Case5');
    ok(html.indexOf('这条是刚提交的评论') >= 0, 'Case5：提交成功后新评论必须立即出现在列表里，actual=' + html.slice(0, 400));
    ok((html.match(/class="tg-comment"/g) || []).length === 2, 'Case5：应渲染 2 条评论（旧响应不得污染列表）');
  }

  /* ---------------- 6. 反向用例：证明以上用例真的能检出 bug ---------------- */

  // 6a. 详情参数名写回 topicId → 站点返回空数组 → 正文补不回来
  {
    const mutant = fixedSource.replace(
      "call('getDataByTopicId', { topic_id: id })",
      "call('getDataByTopicId', { topicId: id })"
    );
    ok(mutant !== fixedSource, 'Case6a：反向替换未命中（getDataByTopicId 的调用形式已变化，请同步用例）');
    const h = createHarness(mutant, defaultResponder());
    h.TG.circle.openTopic('b2ad129437p1i0');
    await settle();
    const html = h.els.layer.innerHTML;
    ok(html.indexOf('半夜路过老家属院') < 0, 'Case6a：参数名传成 topicId 时站点返回 []，正文不可能被补全');
    ok(html.indexOf('动态详情暂时加载不出来') >= 0, 'Case6a：此时应落到降级文案（证明用例 1 的断言有检出能力）');
  }

  // 6b. topic_id 写回 num() → 字符串 ID 被清零
  {
    const mutant = fixedSource.replace(
      'topic_id: normalizeTopicId(t.topic_id !== undefined ? t.topic_id : t.id),',
      'topic_id: num(t.topic_id || t.id),'
    );
    ok(mutant !== fixedSource, 'Case6b：反向替换未命中（normalizeTopic 的 topic_id 行已变化，请同步用例）');
    const h = createHarness(mutant, defaultResponder());
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    const feedHTML = h.els.circleBody.innerHTML;
    // 旧实现用的是本地 num()：U.num('b2ad129437p1i0') 得 null（isNaN(null)==false 兜成 null），
    // 渲染出来是 data-id="null"；若按 U.num 直接兜 0 则是 data-id="0"。两种都算「被清零」。
    ok(feedHTML.indexOf('data-id="null"') >= 0 || feedHTML.indexOf('data-id="0"') >= 0,
      'Case6b：旧逻辑确实把 b2ad129437p1i0 清成了 null/0（证明用例 3 有检出能力），actual=' + feedHTML.slice(0, 300));
    ok(feedHTML.indexOf('b2ad129437p1i0') < 0, 'Case6b：旧逻辑下动态流里不应再有任何原始字符串 ID');
  }

  // 6c. 提交评论后不强制重拉 → 首屏在途时新评论不出现
  {
    const mutant = fixedSource.replace(
      'loadComments(true, true).then(function () {',
      'loadComments(true).then(function () {'
    );
    ok(mutant !== fixedSource, 'Case6c：反向替换未命中（submitReply 的重拉调用已变化，请同步用例）');
    let round = 0;
    const h = createHarness(mutant, function (endpoint) {
      if (endpoint === 'getTopicList') return okBody(REAL_TOPICS);
      if (endpoint === 'getAllCircleData') return okBody({ tags: [], list: [] });
      if (endpoint === 'getDataByTopicId') return okBody(DETAIL_BY_ID['131334']);
      if (endpoint === 'getTopicCommentList') {
        round += 1;
        return okBody({ list: round <= 1 ? COMMENTS_1 : COMMENTS_2, pages: 1 });
      }
      if (endpoint === 'commentSubmit') return okBody(true);
      return okBody(null);
    }, { delay: { getTopicCommentList: 2 } });
    h.TG.circle.bind();
    h.TG.circle.openTopic(131334, 1);
    await settle(30);
    h.els.cReplyInput.value = '这条是刚提交的评论';
    h.fire('circle-reply');
    await settle(30);
    eq(callsTo(h, 'getTopicCommentList').length, 1,
      'Case6c：旧逻辑被「在途去重」挡掉，提交后不会重拉（证明用例 5 有检出能力）');
    h.releaseOne();
    await settle(40);
    ok(h.els.cComments.innerHTML.indexOf('这条是刚提交的评论') < 0,
      'Case6c：旧逻辑下新评论确实不会出现（用户体感=「发完评论列表不刷新」）');
  }

  /* ---------------- 7. 静态反证：ID 不得再被 num() 清零 ---------------- */
  {
    const code = fixedSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    ok(!/topic_id\s*:\s*num\(/.test(code), 'Case7：可执行代码里仍存在 `topic_id: num(...)`（会把非数字 ID 清成 0）');
    ok(!/topicId\s*:\s*num\(/.test(code), 'Case7：可执行代码里仍存在 `topicId: num(...)`');
    ok(/function normalizeTopicId\(/.test(fixedSource), 'Case7：缺少 normalizeTopicId（保留原始 ID 的唯一实现点）');
    ok(/function topicKey\(/.test(fixedSource), 'Case7：缺少 topicKey（同类型 ID 比较的唯一实现点）');
  }

  console.log('[circle_detail_load_check] PASS — 7 组用例全部通过');
  process.exit(0);
}

run().catch(function (err) {
  console.error('[circle_detail_load_check] FAIL —', err && err.message ? err.message : err);
  process.exit(1);
});
