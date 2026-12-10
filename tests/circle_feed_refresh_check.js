#!/usr/bin/env node
/**
 * circle_feed_refresh_check.js — 「灵异圈动态流停在几天前」的回归测试。
 *
 * 真机根因（2026-12-10 主理人实测）：站点 getTopicList 是新鲜的（pages=44，首条就是今天），
 * 但 circle.js 的 update() 在 feed.loaded=true 时**只重绘内存里的旧列表、从不回源**。
 * App 后台常驻几天后切回「灵异圈」Tab，看到的就是几天前的静态快照。
 *
 * 修复：切 Tab 时先立刻重绘现有列表（不白屏），再按 60 秒节流后台静默刷新第一页；
 * 首条 topic_id 没变则不重绘；浮层打开时不打断用户；失败保持列表不动；
 * 静默刷新成功后 paged 重置为 1（丢弃更旧的后续页，「加载更多」从第 2 页继续）。
 *
 * 用法：node tests/circle_feed_refresh_check.js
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
const REAL_DATE = Date;

let failures = 0;
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (actual === expected) return;
  failures += 1;
  throw new Error(msg + '\n      expected=' + JSON.stringify(expected) + '  actual=' + JSON.stringify(actual));
}

/** 造一批动态（firstId 变化即视为「有新内容」）。 */
function makeTopics(firstId, count, label) {
  const out = [];
  for (let i = 0; i < (count || 3); i += 1) {
    const id = Number(firstId) - i;
    out.push({
      topic_id: id,
      title: (label || '动态') + ' ' + id,
      content: '正文 ' + id,
      data: { type: 'say' },
      meta: { ctime: '2026-12-10T15:14:22+08:00', comment: 0, vote: { up: 0 } },
      author: { id: '1', name: '翔哥', avatar: '' },
      circle: { id: 219, name: '灵异' }
    });
  }
  return out;
}

/* ==========================================================================
 * 沙箱（可控时间 + innerHTML 写入计数 + 可控 state）
 * ========================================================================== */

function createHarness(circleSource, responder, opts) {
  const o = opts || {};
  const els = {};
  const calls = [];
  const handlers = {};
  const clock = { offset: o.offset || 0 };
  const store = {
    session: { ok: true, user: { id: 1 } },
    overlay: []
  };
  const domWrites = { circleBody: 0 };

  function makeEl(id) {
    const el = {
      id: id,
      textContent: '',
      value: '',
      style: {},
      getAttribute: function () { return null; },
      setAttribute: function () {},
      addEventListener: function () {},
      querySelector: function () { return null; },
      classList: { add: function () {}, remove: function () {}, contains: function () { return false; }, toggle: function () {} }
    };
    let html = '';
    Object.defineProperty(el, 'innerHTML', {
      get: function () { return html; },
      set: function (v) {
        html = String(v);
        if (Object.prototype.hasOwnProperty.call(domWrites, id)) domWrites[id] += 1;
      }
    });
    return el;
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

  // 可控 Date：circle.js 用 Date.now() 做 60 秒节流，测试里靠 clock.offset 快进
  function FakeDate(a) {
    if (arguments.length === 0) return new REAL_DATE(REAL_DATE.now() + clock.offset);
    return new REAL_DATE(a);
  }
  FakeDate.now = function () { return REAL_DATE.now() + clock.offset; };
  FakeDate.parse = REAL_DATE.parse;
  FakeDate.UTC = REAL_DATE.UTC;
  FakeDate.prototype = REAL_DATE.prototype;

  const sandbox = {
    console: console,
    Date: FakeDate,
    Math: Math, JSON: JSON, Promise: Promise, Object: Object, Array: Array,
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
      calls.push({ endpoint: endpoint, params: payload, paged: Number(payload.paged) || 0 });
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
      empty: function (x) { return '<div class="tg-empty">' + String((x && x.title) || '') + '</div>'; },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      layer: function () { return els.layer; }
    },
    state: {
      get: function (k) { return store[k]; },
      set: function (obj) { Object.assign(store, obj || {}); }
    },
    toast: function () {}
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
    clock: clock,
    store: store,
    domWrites: domWrites,
    fire: function (action) {
      const fn = handlers[action];
      ok(typeof fn === 'function', '未注册 data-action="' + action + '"');
      fn(makeEl('target'));
    },
    feedCalls: function () {
      return calls.filter(function (c) { return c.endpoint === 'getTopicList'; });
    },
    articleCount: function () {
      return (String(els.circleBody.innerHTML).match(/class="tg-topic"/g) || []).length;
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

async function run() {
  const fixedSource = fs.readFileSync(CIRCLE, 'utf8').replace(/\r\n/g, '\n');
  ok(fixedSource.length > 1000, 'circle.js 源码读取失败');

  /** 站点 responder：getTopicList 按 pages/paged 回包，数据由 state.topics 决定。 */
  function siteResponder(state) {
    return function (endpoint) {
      if (endpoint === 'getTopicList') {
        if (state.failFeed) return { ok: false, status: 502, message: '转发失败', data: null };
        return { ok: true, status: 200, data: { pages: state.pages || 2, data: state.topics } };
      }
      if (endpoint === 'getAllCircleData') return { ok: true, status: 200, data: { tags: [], list: [] } };
      if (endpoint === 'getTopicCommentList') return { ok: true, status: 200, data: { list: [], pages: 0 } };
      return { ok: true, status: 200, data: null };
    };
  }

  /** 挂载 + 等首屏。 */
  async function boot(state, opts) {
    const h = createHarness(fixedSource, siteResponder(state), opts);
    h.TG.circle.bind();
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    return h;
  }

  /* ---------------- 1. 距上次成功加载 < 60s：切 Tab 不发请求（只重绘） ---------------- */
  {
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 2 };
    const h = await boot(state);
    eq(h.articleCount(), 3, '1：前置条件——首屏应渲染 3 条');
    const before = h.feedCalls().length;
    h.domWrites.circleBody = 0;
    h.TG.circle.update();
    await settle();
    eq(h.feedCalls().length, before, '1：60 秒内切 Tab 不得重复请求 getTopicList');
    eq(h.domWrites.circleBody, 1, '1：60 秒内切 Tab 应只重绘一次（不请求）');
  }

  /* ---------------- 2. 距上次 >= 60s：发一次 getTopicList 并替换成新内容 ---------------- */
  {
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 2 };
    const h = await boot(state);
    const firstCallCount = h.feedCalls().length;
    // 模拟「App 后台几天后再切回 Tab」：时间快进 61 秒 + 站点已有新动态
    h.clock.offset = 61 * 1000;
    state.topics = makeTopics(300, 3, '新动态');
    h.domWrites.circleBody = 0;
    h.TG.circle.update();
    await settle();

    eq(h.feedCalls().length, firstCallCount + 1, '2：超过 60 秒必须后台回源一次 getTopicList');
    eq(h.feedCalls()[h.feedCalls().length - 1].paged, 1, '2：静默刷新只拉第一页');
    const html = h.els.circleBody.innerHTML;
    ok(html.indexOf('新动态 300') >= 0, '2：应显示站点最新动态，实际=' + html.slice(0, 300));
    ok(html.indexOf('老动态 200') < 0, '2：旧列表应被替换（不留旧首条）');
    eq(h.domWrites.circleBody, 2, '2：update 先重绘一次 + 静默刷新有变化后再重绘一次');
  }

  /* ---------------- 3. 首条 topic_id 相同 → 不触发重绘 ---------------- */
  {
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 2 };
    const h = await boot(state);
    h.clock.offset = 61 * 1000;
    // 站点返回同样首条（其它字段可以变，但 ID 相同视为「没有新内容」）
    state.topics = makeTopics(200, 3, '同一批');
    h.domWrites.circleBody = 0;
    h.TG.circle.update();
    await settle();
    eq(h.domWrites.circleBody, 1, '3：首条 ID 未变时静默刷新不得重绘（只保留 update 自身的重绘）');
  }

  /* ---------------- 4. 静默刷新失败 → 列表保持不动，不显示错误态 ---------------- */
  {
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 2 };
    const h = await boot(state);
    const htmlBefore = h.els.circleBody.innerHTML;
    h.clock.offset = 61 * 1000;
    state.failFeed = true;
    h.domWrites.circleBody = 0;
    h.TG.circle.update();
    await settle();
    eq(h.articleCount(), 3, '4：静默刷新失败后列表条数不得变化');
    ok(h.els.circleBody.innerHTML.indexOf('老动态 200') >= 0, '4：失败后仍应显示原列表');
    ok(h.els.circleBody.innerHTML.indexOf('tg-skeleton') < 0, '4：失败后不得显示骨架屏');
    ok(h.els.circleBody.innerHTML.indexOf('这个圈子还没有动态') < 0, '4：失败后不得显示空态');
    eq(h.domWrites.circleBody, 1, '4：失败时只有 update 自身的那次重绘');
    ok(htmlBefore.length > 0, '4：前置条件——首屏应有内容');
  }

  /* ---------------- 5. 浮层打开时不打断用户（数据更新但不重建列表） ---------------- */
  {
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 2 };
    const h = await boot(state);
    h.store.overlay = [{ name: 'circle' }]; // 模拟详情层打开
    h.clock.offset = 61 * 1000;
    state.topics = makeTopics(300, 3, '新动态');
    h.domWrites.circleBody = 0;
    h.TG.circle.update();
    await settle();
    eq(h.feedCalls().length, 2, '5：浮层打开时仍应回源（数据要新鲜）');
    eq(h.domWrites.circleBody, 0, '5：浮层打开时不得重建底层列表（连 update 自身那次也要跳过）');
    // 数据已更新：关掉浮层后任意一次重绘就能带出新内容
    h.store.overlay = [];
    h.TG.circle.update();
    await settle();
    ok(h.els.circleBody.innerHTML.indexOf('新动态 300') >= 0, '5：浮层关闭后的重绘应带出已更新的数据');
  }

  /* ---------------- 6. 静默刷新后 paged 重置为 1，「加载更多」从第 2 页继续 ---------------- */
  {
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 5 };
    const h = await boot(state);
    eq(h.feedCalls()[0].paged, 1, '6：首屏 paged=1');
    h.fire('circle-more');
    await settle();
    eq(h.feedCalls()[h.feedCalls().length - 1].paged, 2, '6：加载更多应为 paged=2');
    // 静默刷新拉到新第一页
    h.clock.offset = 61 * 1000;
    state.topics = makeTopics(300, 3, '新动态');
    h.TG.circle.update();
    await settle();
    // 再加载更多：应从第 2 页继续（而不是第 3 页，也不能丢掉游标）
    h.fire('circle-more');
    await settle();
    eq(h.feedCalls()[h.feedCalls().length - 1].paged, 2,
      '6：静默刷新必须把 paged 重置为 1，加载更多从第 2 页继续');
  }

  /* ---------------- 7. 反向用例：去掉静默刷新 → 60 秒后切 Tab 仍不回源 ---------------- */
  {
    const legacy = fixedSource.replace('    refreshFeedSilently();', '');
    ok(legacy !== fixedSource, '7：反向替换未命中（update() 里的 refreshFeedSilently 已变化，请同步用例）');
    const state = { topics: makeTopics(200, 3, '老动态'), pages: 2 };
    const h = createHarness(legacy, siteResponder(state));
    h.TG.circle.bind();
    h.TG.circle.mount(h.els.circleBody);
    await settle();
    const before = h.feedCalls().length;
    h.clock.offset = 61 * 1000;
    state.topics = makeTopics(300, 3, '新动态');
    h.TG.circle.update();
    await settle();
    eq(h.feedCalls().length, before, '7：旧实现（不静默刷新）60 秒后也不回源，证明用例 2 有检出能力');
    ok(h.els.circleBody.innerHTML.indexOf('新动态') < 0, '7：旧实现确实一直显示旧列表（复现「停在几天前」）');
  }

  /* ---------------- 8. 静态 + 三处同步 ---------------- */
  {
    ok(/refreshFeedSilently\(\)/.test(fixedSource), '8：缺少 refreshFeedSilently 实现点');
    ok(/FEED_REFRESH_MS = 60 \* 1000/.test(fixedSource), '8：缺少 60 秒节流常量');
    ok(/\{ silent: true \}/.test(fixedSource), '8：加载态必须支持 silent 模式（不清空/不骨架）');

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

  console.log('[circle_feed_refresh_check] PASS — 静默刷新 7 组用例 + 反向验证全部通过');
  process.exit(0);
}

run().catch(function (err) {
  console.error('[circle_feed_refresh_check] FAIL —', err && err.message ? err.message : err);
  if (failures) console.error('      failures=' + failures);
  process.exit(1);
});
