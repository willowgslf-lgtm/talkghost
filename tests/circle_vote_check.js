#!/usr/bin/env node
/**
 * circle_vote_check.js — 「灵异圈点赞失败」的回归测试。
 *
 * 真实根因（2026-12-10 主理人从站点主题源码定位）：
 *   普通动态的点赞绑定是 `postVote(ti,'up',item.topic_id)`，主题实现为
 *     POST b2_rest_url+'postVote'  body: type=up&post_id=<topic_id>  → {up:±1|0, down:…}（增量）
 *   而 `topicVote(ti,0/1)` 是 **PK 投票类型专用**（index 是选项下标）。
 *   旧实现调 `call('topicVote', {topic_id, index})`：接口名、参数名、语义三处全错，
 *   站点没记录点赞 → 前端只能回滚 + 弹「点赞失败」。
 *
 * 用例：
 *   1. 点赞请求的 endpoint 必须是 postVote，参数必须是 {type:'up', post_id}（不得出现 topic_id/index）。
 *   2. 回包 {up:1} → 计数 +1、vote_set=true（用站点增量校正，不靠本地 ±1 假设）。
 *   3. 回包 {up:-1} → 计数 -1、vote_set=false（取消点赞）。
 *   4. 回包 {up:0} → 计数回到点击前值（站点说没变化，不能假涨）。
 *   5. res.ok=false / res.data 为裸 false → 回滚到点击前 + toast「点赞失败」。
 *   6. 详情层点赞同样走 postVote，并同步回动态流。
 *   7. 反向用例：把调用改回 topicVote({topic_id,index}) → 站点路径错误（证明用例 1 有检出能力）。
 *
 * 用法：node tests/circle_vote_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const API = path.join(ROOT, 'js', 'api.js');
const CIRCLE = path.join(ROOT, 'js', 'circle.js');

/** 动态流样本（第 1 条已有 2 个赞、未点过）。 */
const TOPICS = {
  pages: 1,
  data: [{
    topic_id: 131334,
    title: '半夜路过老家属院',
    content: '夜里十二点从老院门口过，听见有人喊我小名。',
    data: { type: 'say' },
    meta: { ctime: '2026-12-02T16:23:16+08:00', comment: 3, vote: { up: 2, isset_up: false } },
    author: { id: '1774', name: '止卿尘', avatar: '' },
    circle: { id: 219, name: '灵异' }
  }]
};

const COMMENT_ROWS = { list: [], pages: 0 };

let failures = 0;
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (actual === expected) return;
  failures += 1;
  throw new Error(msg + '\n      expected=' + JSON.stringify(expected) + '  actual=' + JSON.stringify(actual));
}

/* ==========================================================================
 * 沙箱
 * ========================================================================== */

function createHarness(circleSource, responder, overrides) {
  const srcOverride = overrides || {};
  const els = {};
  const calls = [];
  const toasts = [];
  const handlers = {};

  function makeEl(id, attrs) {
    const own = attrs || {};
    return {
      id: id,
      innerHTML: '',
      textContent: '',
      value: '',
      style: {},
      getAttribute: function (k) { return Object.prototype.hasOwnProperty.call(own, k) ? String(own[k]) : null; },
      setAttribute: function () {},
      addEventListener: function () {},
      querySelector: function () { return null; },
      classList: { add: function () {}, remove: function () {}, contains: function () { return false; }, toggle: function () {} }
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
    Date: Date, Math: Math, JSON: JSON, Promise: Promise, Object: Object, Array: Array,
    String: String, Number: Number, Boolean: Boolean, Map: Map, Set: Set,
    Error: Error, RegExp: RegExp, isNaN: isNaN, isFinite: isFinite,
    parseInt: parseInt, parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
    setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate,
    fetch: function (url, init) {
      let payload = {};
      try {
        payload = JSON.parse((init && init.body) || '{}');
      } catch (err) {
        payload = {};
      }
      const endpoint = String(payload.endpoint || '');
      calls.push({ url: String(url), endpoint: endpoint, params: payload });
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
    util: {
      esc: function (s) {
        return String(s === undefined || s === null ? '' : s)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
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
      avatar: function (name) { return '<span class="tg-avatar" data-name="' + name + '"></span>'; },
      skeleton: function (kind) { return '<div class="tg-skeleton" data-kind="' + kind + '"></div>'; },
      empty: function (o) { return '<div class="tg-empty">' + String((o && o.title) || '') + '</div>'; },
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
  const apiCode = srcOverride.api !== undefined ? srcOverride.api : fs.readFileSync(API, 'utf8');
  const circleCode = srcOverride.circle !== undefined ? srcOverride.circle : circleSource;
  vm.runInContext(apiCode, sandbox, { filename: API });
  vm.runInContext(circleCode, sandbox, { filename: CIRCLE });

  return {
    TG: TG,
    els: els,
    calls: calls,
    toasts: toasts,
    handlers: handlers,
    /** 触发 data-action 处理器（可带 data-* 属性）。 */
    fire: function (action, attrs) {
      const fn = handlers[action];
      ok(typeof fn === 'function', 'circle.js 未注册 data-action="' + action + '" 处理器');
      fn(makeEl(action, attrs));
    },
    voteCalls: function () {
      return calls.filter(function (c) { return c.endpoint === 'postVote' || c.endpoint === 'topicVote'; });
    }
  };
}

function settle(rounds) {
  let p = Promise.resolve();
  const n = rounds || 60;
  for (let i = 0; i < n; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/** 站点 responder：动态流固定，postVote 按队列依次回包。 */
function siteResponder(voteReplies) {
  const queue = voteReplies.slice();
  return function (endpoint) {
    if (endpoint === 'getTopicList') return { ok: true, status: 200, data: TOPICS };
    if (endpoint === 'getAllCircleData') return { ok: true, status: 200, data: { tags: [], list: [] } };
    if (endpoint === 'getTopicCommentList') return { ok: true, status: 200, data: COMMENT_ROWS };
    if (endpoint === 'getDataByTopicId') return { ok: true, status: 200, data: TOPICS.data[0] };
    if (endpoint === 'postVote') {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return next;
    }
    return { ok: true, status: 200, data: null };
  };
}

/** 站点成功回包（增量）。 */
function voteOk(up) {
  return { ok: true, status: 200, data: { up: up, down: 0 } };
}

/** 站点失败回包。 */
function voteFail(message) {
  return {
    ok: false,
    status: 403,
    message: message || '操作没有成功，请稍后重试',
    data: { code: 'circle_error', message: message || '操作没有成功，请稍后重试' }
  };
}

/** 从动态流 HTML 里取第 1 张卡片的点赞数。 */
function feedVoteCount(html) {
  const m = /data-action="circle-vote"[^>]*>[\s\S]*?<span>(\d+)<\/span>/.exec(String(html));
  return m ? Number(m[1]) : null;
}

/** 从动态流 HTML 里判断第 1 张卡片是否已赞。 */
function feedVoteOn(html) {
  // v4 FB 卡片：选中态是 .fb-card-actions button.on
  return /data-action="circle-vote"[^>]*class="on"/.test(String(html));
}

async function run() {
  const fixedSource = fs.readFileSync(CIRCLE, 'utf8').replace(/\r\n/g, '\n');
  ok(fixedSource.length > 1000, 'circle.js 源码读取失败');

  /** 启动：挂载动态流 + 注册事件，返回取点赞数的辅助。 */
  async function boot(replies) {
    const h = createHarness(fixedSource, siteResponder(replies));
    h.TG.circle.bind();
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    return h;
  }

  const clickVote = function (h, topicId) {
    h.fire('circle-vote', { 'data-id': String(topicId), 'data-index': '0' });
  };

  /* ---------------- 1. endpoint 与参数形态 ---------------- */
  {
    const h = await boot([voteOk(1)]);
    eq(feedVoteCount(h.els.circleBody.innerHTML), 2, '1：前置条件——初始点赞数应为 2');
    eq(feedVoteOn(h.els.circleBody.innerHTML), false, '1：前置条件——初始未点赞');
    clickVote(h, 131334);
    await settle();

    const votes = h.voteCalls();
    eq(votes.length, 1, '1：应恰好发出 1 次点赞请求');
    eq(votes[0].endpoint, 'postVote', '1：点赞必须调 b2/v1/postVote（普通动态点赞的站点实现），而不是 topicVote');
    eq(votes[0].params.type, 'up', '1：postVote 的 type 必须是 up');
    eq(String(votes[0].params.post_id), '131334', '1：postVote 的 post_id 必须是动态 ID');
    ok(votes[0].params.topic_id === undefined,
      '1：不得再传 topic_id（站点 postVote 不认这个参数名），actual=' + JSON.stringify(votes[0].params));
    ok(votes[0].params.index === undefined,
      '1：不得再传 index（那是 PK 投票的选项下标），actual=' + JSON.stringify(votes[0].params));
  }

  /* ---------------- 2. {up:1} → +1 且已赞 ---------------- */
  {
    const h = await boot([voteOk(1)]);
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 3, '2：站点回 up=1 后计数应为 3');
    eq(feedVoteOn(h.els.circleBody.innerHTML), true, '2：站点回 up=1 后应显示已点赞');
    eq(h.toasts.length, 0, '2：成功时不应有 toast');
  }

  /* ---------------- 3. {up:-1} → -1 且取消赞 ---------------- */
  {
    const h = await boot([voteOk(-1)]);
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 1, '3：站点回 up=-1 后计数应为 1（取消点赞）');
    eq(feedVoteOn(h.els.circleBody.innerHTML), false, '3：站点回 up=-1 后应显示未点赞');
  }

  /* ---------------- 4. {up:0} → 回到点击前值（不能假涨） ---------------- */
  {
    const h = await boot([voteOk(0)]);
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 2, '4：站点回 up=0 时必须回到点击前的 2（不能乐观假涨到 3）');
    eq(feedVoteOn(h.els.circleBody.innerHTML), false, '4：up=0 时 vote_set 应为 false');
  }

  /* ---------------- 4b. 已赞状态下再次点击，站点回 up=-1 → 取消 ---------------- */
  {
    const h = await boot([voteOk(1), voteOk(-1)]);
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 3, '4b：先点赞 → 3');
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 2, '4b：再点取消 → 回到 2');
    eq(feedVoteOn(h.els.circleBody.innerHTML), false, '4b：取消后应为未赞');
    eq(h.voteCalls()[1].params.type, 'up', '4b：取消点赞站点也用 type=up（增量 -1 表示取消）');
  }

  /* ---------------- 5. 失败回滚 ---------------- */
  {
    const h = await boot([voteFail('操作没有成功，请稍后重试')]);
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 2, '5：失败必须回滚到点击前的 2');
    eq(feedVoteOn(h.els.circleBody.innerHTML), false, '5：失败必须回滚为未赞');
    ok(h.toasts.length >= 1, '5：失败必须 toast 提示');
    ok(/点赞失败|操作没有成功/.test(h.toasts[0].msg), '5：toast 文案应可读，实际=' + h.toasts[0].msg);
  }

  /* ---------------- 5b. 回包是裸 false → 视为失败回滚 ---------------- */
  {
    const h = await boot([{ ok: true, status: 200, data: false }]);
    clickVote(h, 131334);
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 2, '5b：站点回裸 false 时不得涨计数');
    eq(feedVoteOn(h.els.circleBody.innerHTML), false, '5b：站点回裸 false 时 vote_set 应为 false');
    ok(h.toasts.length >= 1, '5b：裸 false 也要 toast 失败提示');
  }

  /* ---------------- 6. 详情层点赞同样走 postVote ---------------- */
  {
    const h = await boot([voteOk(1)]);
    h.fire('circle-open', { 'data-id': '131334', 'data-index': '0' });
    await settle();
    h.fire('circle-vote-detail');
    await settle();

    const votes = h.voteCalls();
    eq(votes.length, 1, '6：详情层点赞应发出 1 次点赞请求');
    eq(votes[0].endpoint, 'postVote', '6：详情层点赞也必须走 postVote');
    eq(votes[0].params.type, 'up', '6：详情层点赞 type=up');
    eq(String(votes[0].params.post_id), '131334', '6：详情层点赞 post_id 应为当前动态');
    // 详情层渲染出的计数
    ok(/data-action="circle-vote-detail"[\s\S]{0,200}?<span>3<\/span>/.test(h.els.layer.innerHTML),
      '6：详情层点赞数应更新为 3，actual=' + h.els.layer.innerHTML.slice(0, 500));
    // 同步回动态流
    eq(feedVoteCount(h.els.circleBody.innerHTML), 3, '6：详情点赞后动态流列表也应同步为 3');
  }

  /* ---------------- 7. 反向用例：改回 topicVote → 接口与参数都错 ---------------- */
  {
    const legacy = fixedSource.replace(
      "return call('postVote', { type: 'up', post_id: topicId });",
      "return call('topicVote', { topic_id: topicId, index: 0 });"
    );
    ok(legacy !== fixedSource, '7：反向替换未命中（postVoteUp 的实现已变化，请同步用例）');
    const h = createHarness(legacy, siteResponder([voteOk(1)]));
    h.TG.circle.bind();
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    h.fire('circle-vote', { 'data-id': '131334', 'data-index': '0' });
    await settle();
    const votes = h.voteCalls();
    eq(votes[0].endpoint, 'topicVote', '7：旧实现确实调了 topicVote（PK 投票专用接口），证明用例 1 有检出能力');
    ok(votes[0].params.topic_id !== undefined, '7：旧实现传的是 topic_id（站点 postVote 不认）');
    ok(votes[0].params.index !== undefined, '7：旧实现传了 index（PK 选项下标，语义错误）');
  }

  /* ---------------- 7b. 反向用例：改回本地 ±1 假设（不看站点增量）→ up=0 会假涨 ---------------- */
  {
    const legacy = fixedSource.replace(
      '      t.vote = Math.max(0, wasVote + delta);\n      t.vote_set = delta > 0;',
      '      t.vote = Math.max(0, wasVote + (wasOn ? -1 : 1));\n      t.vote_set = !wasOn;'
    );
    ok(legacy !== fixedSource, '7b：反向替换未命中（vote() 的增量校正已变化，请同步用例）');
    const h = createHarness(legacy, siteResponder([voteOk(0)]));
    h.TG.circle.bind();
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    h.fire('circle-vote', { 'data-id': '131334', 'data-index': '0' });
    await settle();
    eq(feedVoteCount(h.els.circleBody.innerHTML), 3,
      '7b：旧逻辑（不看站点增量）会把 up=0 也涨成 3，证明用例 4 有检出能力');
  }

  /* ---------------- 8. 静态检查 + 三处同步 ---------------- */
  {
    const code = fixedSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    ok(!/call\(\s*'topicVote'/.test(code), '8：可执行代码里仍存在 call(\'topicVote\')（应改为 postVote）');
    ok(/call\('postVote', \{ type: 'up', post_id: topicId \}\)/.test(fixedSource),
      '8：缺少 postVoteUp 的唯一实现点（call(\'postVote\', {type:\'up\', post_id})）');

    const copies = [
      path.join(ROOT, 'js', 'circle.js'),
      path.join(ROOT, 'web', 'js', 'circle.js'),
      path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'js', 'circle.js')
    ];
    const hashes = copies.map(function (p) {
      ok(fs.existsSync(p), '8：缺少文件 ' + p);
      try {
        execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
      } catch (err) {
        throw new Error('8：node --check 失败 ' + p);
      }
      return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    });
    ok(hashes[0] === hashes[1] && hashes[0] === hashes[2],
      '8：三处 circle.js sha256 不一致：' + JSON.stringify(hashes));
    console.log('      sha256(circle.js x3) = ' + hashes[0]);
  }

  console.log('[circle_vote_check] PASS — 点赞接口/增量语义/回滚/详情同步 共 10 组用例通过');
  process.exit(0);
}

run().catch(function (err) {
  console.error('[circle_vote_check] FAIL —', err && err.message ? err.message : err);
  if (failures) console.error('      failures=' + failures);
  process.exit(1);
});
