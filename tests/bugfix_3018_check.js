#!/usr/bin/env node
/**
 * bugfix_3018_check.js — v3.0.18 四条追加修复的回归测试。
 *
 * 覆盖：
 *   F. 客户端不得把「匿名请求被站点要求登录」当成会话过期
 *      （api.js normalizeCall 必须尊重代理给出的 reason='forbidden'，不得反推 401；
 *        而未带 reason 的旧代理响应仍按 401 处理，保证真过期还能登出）。
 *   G. 转生码强制刷新：api.rebirthCode(true) 必须打到 /api/rebirth-code?force=1，
 *      自动拉取仍走缓存；profile.js 手动点击必须传 force。
 *   H. 签到状态：mission 的多种字段/日期形态都要能判出「今天已签到」，
 *      判不出来必须是 null（不能冒充 false）；站点回「今日已签到」时 sign()
 *      要直接落成已签到状态并提示「今天已经签过了」；maybeRefresh(true) 必须绕过节流。
 *   + 四份前端文件在三处（js / web / android assets）sha256 一致。
 *
 * 用法：node tests/bugfix_3018_check.js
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
  social: path.join(ROOT, 'js', 'social.js'),
  profile: path.join(ROOT, 'js', 'profile.js')
};
const COPIES = ['api.js', 'social.js', 'profile.js', 'circle.js'];

/* ==========================================================================
 * 断言
 * ========================================================================== */

let failures = 0;
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (actual === expected) return;
  failures += 1;
  throw new Error(msg + '：expected=' + JSON.stringify(expected) + '，actual=' + JSON.stringify(actual));
}

/* ==========================================================================
 * 沙箱
 * ========================================================================== */

function createHarness(responder, overrides) {
  const srcOverride = overrides || {};
  const els = {};
  function makeEl(id) {
    return {
      id: id,
      innerHTML: '',
      textContent: '',
      value: '',
      className: '',
      hidden: false,
      style: { setProperty: function () {} },
      classList: {
        _s: {},
        add: function (c) { this._s[c] = 1; },
        remove: function (c) { delete this._s[c]; },
        toggle: function (c) { if (this._s[c]) delete this._s[c]; else this._s[c] = 1; },
        contains: function (c) { return !!this._s[c]; }
      },
      getAttribute: function () { return null; },
      setAttribute: function () {},
      removeAttribute: function () {},
      addEventListener: function () {},
      removeEventListener: function () {},
      querySelector: function () { return null; },
      querySelectorAll: function () { return []; },
      closest: function () { return null; },
      appendChild: function (n) { return n; },
      focus: function () {},
      blur: function () {}
    };
  }
  ['toast', 'mainScroll', 'tabBar', 'layer-auth', 'layer-comments', 'app', 'profileRoot']
    .forEach(function (id) { els[id] = makeEl(id); });

  const storeMap = {};
  const localStorage = {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(storeMap, k) ? storeMap[k] : null; },
    setItem: function (k, v) { storeMap[k] = String(v); },
    removeItem: function (k) { delete storeMap[k]; },
    key: function (i) { return Object.keys(storeMap)[i] || null; },
    clear: function () { Object.keys(storeMap).forEach(function (k) { delete storeMap[k]; }); }
  };
  Object.defineProperty(localStorage, 'length', { get: function () { return Object.keys(storeMap).length; } });

  const documentMock = {
    getElementById: function (id) { return Object.prototype.hasOwnProperty.call(els, id) ? els[id] : null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    addEventListener: function () {},
    removeEventListener: function () {},
    createElement: function () { return makeEl('created'); },
    documentElement: { style: { setProperty: function () {} } },
    body: makeEl('body')
  };

  const log = { fetch: [], toasts: [], authLost: 0 };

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
    isFinite: isFinite,
    parseInt: parseInt,
    parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    setImmediate: setImmediate,
    AbortController: typeof AbortController === 'function' ? AbortController : undefined,
    localStorage: localStorage,
    location: { pathname: '/', search: '', hash: '', origin: 'https://app.local' },
    navigator: { userAgent: 'node-regression', onLine: true },
    document: documentMock,
    fetch: function (url, init) {
      let payload = {};
      try {
        payload = JSON.parse((init && init.body) || '{}');
      } catch (err) {
        payload = {};
      }
      const endpoint = String(payload.endpoint || '');
      log.fetch.push({ url: String(url), endpoint: endpoint, payload: payload });
      const out = responder(String(url), endpoint, payload) || {};
      if (out.reject) return Promise.reject(out.reject);
      const status = out.status || 200;
      const body = out.body === undefined ? null : out.body;
      return Promise.resolve({
        status: status,
        ok: status >= 200 && status < 300,
        headers: { get: function () { return ''; } },
        text: function () { return Promise.resolve(JSON.stringify(body)); },
        blob: function () { return Promise.resolve(null); }
      });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  ['core', 'ui', 'api', 'social'].forEach(function (key) {
    const custom = srcOverride[key];
    const code = custom !== undefined ? custom : fs.readFileSync(SRC[key], 'utf8');
    vm.runInContext(code, sandbox, { filename: SRC[key] });
  });

  const TG = sandbox.TG;
  // 未加载的模块用最小替身补齐（social.js / profile.js 只在运行期用到它们）
  if (!TG.overlays) TG.overlays = { auth: { open: function () {} } };
  if (!TG.views) TG.views = { update: function () {}, isMounted: function () { return false; } };
  if (!TG.data) TG.data = { byId: function () { return null; } };

  // toast 走 bus 事件，这里挂监听收集文案
  TG.bus.on('tg:toast', function (p) { log.toasts.push(String((p && p.msg) || '')); });
  TG.bus.on('tg:auth-lost', function () { log.authLost += 1; });

  return { TG: TG, log: log, els: els, document: documentMock };
}

/** 等 Promise + 定时器链走完。 */
function settle(rounds) {
  let p = Promise.resolve();
  const n = rounds || 40;
  for (let i = 0; i < n; i += 1) {
    p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
  }
  return p;
}

/* ==========================================================================
 * 用例
 * ========================================================================== */

async function run() {
  /* ---------------- F1. 代理判为 forbidden 时不得反推 401 ---------------- */
  {
    const h = createHarness(function () {
      // Kotlin 代理现在的真实返回：HTTP 200 + {ok:false,status:403,reason:'forbidden'}
      return {
        status: 200,
        body: {
          ok: false,
          status: 403,
          reason: 'forbidden',
          message: '请先登录',
          data: { code: 'circle_error', message: '请先登录' }
        }
      };
    });
    const env = await h.TG.api.call('getTopicCommentList', { topicId: 'b2ad129437p1i0' });
    eq(env.ok, false, 'F1：应失败');
    eq(env.status, 403, 'F1：必须保留 403，不能改写成 401（401 会被当成会话过期）');
    eq(env.reason, 'forbidden', 'F1：reason 应透传代理的 forbidden');
    eq(h.log.authLost, 0, 'F1：不得广播 tg:auth-lost（否则已登录用户被踢下线）');
  }

  /* ---------------- F2. 旧代理响应（无 reason）仍按 401 处理 ---------------- */
  {
    const h = createHarness(function () {
      return { status: 200, body: { ok: false, status: 403, data: { code: 'user_error', message: '请先登录' } } };
    });
    const env = await h.TG.api.call('topicVote', { topic_id: 131334, index: 0 });
    eq(env.status, 401, 'F2：无 reason 的旧语义仍要归一成 401（真过期要能登出）');
    eq(env.reason, 'auth', 'F2：reason 应为 auth');
  }

  /* ---------------- F2b. 「登录已过期，请重新登录」必须能认出来（真过期） ---------------- */
  {
    const h = createHarness(function () {
      return {
        status: 200,
        body: {
          ok: false,
          status: 403,
          data: { code: 'comment_error', message: '登录已过期，请重新登录', status: 403 }
        }
      };
    });
    const env = await h.TG.api.call('getUserInfo', {});
    eq(env.status, 401, 'F2b：过期文案必须归一成 401，否则用户拿不到重新登录引导');
    eq(env.reason, 'auth', 'F2b：reason 应为 auth');
  }

  /* ---------------- F2c. 代理判定 forbidden 时，过期文案也不能登出 ---------------- */
  {
    const h = createHarness(function () {
      return {
        status: 200,
        body: {
          ok: false,
          status: 403,
          reason: 'forbidden',
          message: '操作没有成功，请稍后重试',
          data: { code: 'comment_error', message: '登录已过期，请重新登录' }
        }
      };
    });
    const env = await h.TG.api.call('topicVote', { topic_id: 131334, index: 0 });
    eq(env.status, 403, 'F2c：带 forbidden 时不反推 401（匿名请求不得登出）');
    eq(env.reason, 'forbidden', 'F2c：reason 应为 forbidden');
  }

  /* ---------------- F3. HTTP 401 直通（真过期） ---------------- */
  {
    const h = createHarness(function () {
      return { status: 401, body: { ok: false, status: 401, message: '请先登录', reason: 'auth' } };
    });
    const env = await h.TG.api.call('getUserInfo', {});
    eq(env.status, 401, 'F3：HTTP 401 仍应是 401');
    eq(h.log.authLost, 1, 'F3：真过期必须广播一次 tg:auth-lost');
  }

  /* ---------------- G1. 转生码 force 参数打到 URL 上 + data 保留 stale/cached ---------------- */
  {
    const h = createHarness(function () {
      return { status: 200, body: { ok: true, code: '654321', cached: false } };
    });
    await h.TG.api.rebirthCode();
    eq(h.log.fetch[h.log.fetch.length - 1].url, '/api/rebirth-code', 'G1：自动拉取不得带 force');
    await h.TG.api.rebirthCode(true);
    eq(h.log.fetch[h.log.fetch.length - 1].url, '/api/rebirth-code?force=1',
      'G1：手动刷新必须带 ?force=1（否则永远拿到缓存里的旧码）');
    const env = await h.TG.api.rebirthCode(true);
    eq(env.ok, true, 'G1：应解析成功');
    eq(env.data.code, '654321', 'G1：data.code 应是转生码字符串');
    eq(env.data.stale, false, 'G1：本次真取到 → stale=false');
    eq(env.data.cached, false, 'G1：本次真取到 → cached=false');
  }

  /* ---------------- G1b. 新鲜缓存命中：可以正常展示 ---------------- */
  {
    const h = createHarness(function () {
      return { status: 200, body: { ok: true, code: '8167', cached: true } };
    });
    const env = await h.TG.api.rebirthCode();
    eq(env.ok, true, 'G1b：30 分钟内的新鲜缓存属于允许的缓存，应 ok');
    eq(env.data.code, '8167', 'G1b：code 应可展示');
    eq(env.data.cached, true, 'G1b：cached 标记必须保留（前端据此知道是缓存值）');
    eq(env.data.stale, false, 'G1b：新鲜缓存不是 stale');
  }

  /* ---------------- G1c. stale 旧值绝不冒充当前值 ---------------- */
  {
    const h = createHarness(function () {
      // 代理现在对 stale 返回 ok:false + stale:true（不再伪装成功）
      return {
        status: 200,
        body: {
          ok: false,
          code: '8167',
          cached: true,
          stale: true,
          reason: 'stale',
          message: '暂时取不到最新的转生码，可能已过期，请点击重试'
        }
      };
    });
    const env = await h.TG.api.rebirthCode();
    eq(env.ok, false, 'G1c：stale 旧值不得算成功');
    eq(env.data.stale, true, 'G1c：必须把 stale 标记透传给前端');
    eq(env.reason, 'stale', 'G1c：reason 应为 stale（前端据此提示已过期）');
    ok(env.message.indexOf('过期') >= 0 || env.message.indexOf('重试') >= 0,
      'G1c：文案要提示过期/重试，实际=' + env.message);
  }

  /* ---------------- G1d. 代理漏了 ok:false 也不能放过 stale ---------------- */
  {
    const h = createHarness(function () {
      return { status: 200, body: { ok: true, code: '8167', stale: true } };
    });
    const env = await h.TG.api.rebirthCode();
    eq(env.ok, false, 'G1d：即使代理误回 ok:true，stale 也必须收敛为失败（防御性）');
  }

  /* ---------------- G2. profile.js 手动点击必须传 force + stale 不展示 ---------------- */
  {
    const src = fs.readFileSync(SRC.profile, 'utf8');
    ok(/TG\.api\.rebirthCode\(!auto\)/.test(src),
      'G2：profile.js 的 fetchRebirthCode 必须把「手动点击」映射成 force=true（TG.api.rebirthCode(!auto)）');
    ok(/payload\.stale !== true/.test(src) && /payload\.stale === true/.test(src),
      'G2：profile.js 必须区分 stale（旧值）与真取到，不能一律展示 code');
    ok(/可能已过期/.test(src), 'G2：stale 时要给「可能已过期」的可读提示');
  }

  /* ---------------- H1. 签到状态：多种站点形态都要判对 ---------------- */
  {
    const h = createHarness(function () { return { status: 200, body: { ok: true, data: {} } }; });
    const build = function (payload, cached) {
      return h.TG.social.mission.build(payload, {}, cached || null);
    };
    const today = h.TG.util.today();
    const cases = [
      [{ mission: { sign_date: today } }, true, 'sign_date=今天'],
      [{ mission: { signed_date: today } }, true, 'signed_date=今天'],
      [{ mission: { sign_date: today + ' 08:30:00' } }, true, 'sign_date 带时分秒'],
      [{ mission: { today_signed: 1 } }, true, 'today_signed=1（数值）'],
      [{ mission: { today_signed: '1' } }, true, 'today_signed="1"（字符串）'],
      [{ mission: { today_signed: 'true' } }, true, 'today_signed="true"'],
      [{ mission: { is_sign: 'TRUE' } }, true, 'is_sign 大写 TRUE'],
      [{ mission: { tk: { is_sign: 1 } } }, true, 'mission.tk.is_sign=1'],
      [{ mission: { tk: { signed: 'yes' } } }, true, 'mission.tk.signed="yes"'],
      [{ mission_today_list: [{ id: 1 }] }, true, '今日签到明细非空'],
      [{ mission: { signed: true, sign_date: '2020-01-01' } }, true, '显式 signed=true 优先'],
      [{ mission: { signed: false } }, false, '显式 signed=false'],
      [{ mission: { today_signed: 0 } }, false, 'today_signed=0'],
      [{ mission: {} }, null, '什么都没给 → 未知'],
      [{ mission: { sign_date: '2020-01-01' } }, null, '日期不是今天 → 未知（不得当 false）'],
      [{ mission: { signed_date: '' } }, null, '空日期 → 未知'],
      [null, null, 'payload 为 null → 未知']
    ];
    for (const item of cases) {
      const vm2 = build(item[0]);
      eq(vm2.signed, item[1], 'H1：' + item[2] + ' 的 signed 判定');
    }
    // 未知态绝不能是 false（§4.4 禁止用 0 冒充未知）
    ok(build({ mission: {} }).signed === null, 'H1：判不出来必须保留 null');
  }

  /* ---------------- H2. 站点回「今日已签到」→ 直接落成已签到 ---------------- */
  {
    const h = createHarness(function (url, endpoint) {
      if (endpoint === 'userMission') {
        return { status: 200, body: { ok: false, status: 403, data: { code: 'circle_error', message: '今日已签到' } } };
      }
      return { status: 200, body: { ok: true, data: {} } };
    });
    h.TG.state.set({ session: { ok: true, user: { id: 1 } }, mission: null });
    const env = await h.TG.social.mission.sign();
    await settle(10);
    eq(env.ok, true, 'H2：站点「已签到」不是失败，sign() 应返回 ok:true');
    eq(env.alreadySigned, true, 'H2：应标记 alreadySigned，前端不再弹「签到失败」');
    ok(h.log.toasts.indexOf('今天已经签过了') >= 0,
      'H2：应提示「今天已经签过了」，实际=' + JSON.stringify(h.log.toasts));
    const vm2 = h.TG.state.get('mission');
    eq(!!(vm2 && vm2.signed === true), true, 'H2：界面状态必须更新为已签到（不能停在未签到）');
  }

  /* ---------------- H3. maybeRefresh(true) 必须绕过 60 秒节流 ---------------- */
  {
    const h = createHarness(function (url, endpoint) {
      if (endpoint === 'getUserMission') {
        return { status: 200, body: { ok: true, data: { mission: { today_signed: 1, credit: 12, tk: { days: 5 } } } } };
      }
      if (endpoint === 'getUserInfo') {
        return { status: 200, body: { ok: true, data: { user_data: { money: 3 } } } };
      }
      return { status: 200, body: { ok: true, data: {} } };
    });
    const today = h.TG.util.today();
    h.TG.state.set({
      session: { ok: true, user: { id: 1 } },
      mission: { signed: false, date: today, fetchedAt: h.TG.util.nowISO(), days: 1 },
      missionAt: Date.now()
    });
    const countMission = function () {
      return h.log.fetch.filter(function (f) { return f.endpoint === 'getUserMission'; }).length;
    };
    // 节流窗口内不 force → 不发请求
    await h.TG.social.mission.maybeRefresh();
    eq(countMission(), 0, 'H3：60 秒内非强制刷新不应回源');
    // force=true → 必须回源
    await h.TG.social.mission.maybeRefresh(true);
    eq(countMission(), 1, 'H3：force=true 必须无条件回源（网站已签、App 未签的修复点）');
    const vm2 = h.TG.state.get('mission');
    eq(vm2.signed, true, 'H3：回源后应变成已签到');
    eq(vm2.days, 5, 'H3：连续天数应来自 mission.tk.days');
  }

  /* ---------------- H4. profile.js 进 Tab 时对不可信缓存强制回源 ---------------- */
  {
    const src = fs.readFileSync(SRC.profile, 'utf8');
    ok(/maybeRefresh\(!trustCache\)/.test(src),
      'H4：profile.js 进「我的」Tab 时必须在本地状态不可信时强制刷新');
  }

  /* ---------------- R1. 反向用例：去掉 forbidden 守卫 → 403 被反推成 401 ---------------- */
  {
    const apiSrc = fs.readFileSync(SRC.api, 'utf8').replace(/\r\n/g, '\n');
    const mutant = apiSrc.replace(
      "const authish = explicitReason !== 'forbidden' &&",
      'const authish = false ||'
    );
    ok(mutant !== apiSrc, 'R1：反向替换未命中（api.js 的 forbidden 守卫已变化，请同步用例）');
    const h = createHarness(function () {
      return {
        status: 200,
        body: {
          ok: false,
          status: 403,
          reason: 'forbidden',
          message: '请先登录',
          data: { code: 'circle_error', message: '请先登录' }
        }
      };
    }, { api: mutant });
    const env = await h.TG.api.call('topicVote', { topic_id: 131334, index: 0 });
    eq(env.status, 401, 'R1：旧逻辑确实把 403「请先登录」反推成 401（证明 F1 有检出能力）');
    ok(env.status !== 403, 'R1：旧逻辑下 403 被改写，证明 F1 的 status 断言有效');
  }

  /* ---------------- R2. 反向用例：去掉日期型签到判定 → 网站已签仍显示未签 ---------------- */
  {
    const socialSrc = fs.readFileSync(SRC.social, 'utf8').replace(/\r\n/g, '\n');
    const mutant = socialSrc.replace(
      '      if (dayOf(dateCandidates[i]) === today) return true;',
      '      if (false) return true;'
    );
    ok(mutant !== socialSrc, 'R2：反向替换未命中（signedOf 的日期判定已变化，请同步用例）');
    const h = createHarness(function () { return { status: 200, body: { ok: true, data: {} } }; }, { social: mutant });
    const today = h.TG.util.today();
    const vm2 = h.TG.social.mission.build({ mission: { sign_date: today } }, {}, null);
    eq(vm2.signed, null, 'R2：旧逻辑读不到 sign_date → 判定为未知（用户看到「未签到」）');
  }

  /* ---------------- S. 三处同步 + node --check ---------------- */
  {
    for (const name of COPIES) {
      const copies = [
        path.join(ROOT, 'js', name),
        path.join(ROOT, 'web', 'js', name),
        path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'js', name)
      ];
      const hashes = copies.map(function (p) {
        ok(fs.existsSync(p), 'S：缺少文件 ' + p);
        const buf = fs.readFileSync(p);
        ok(buf.length > 0, 'S：文件为空 ' + p);
        try {
          execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
        } catch (err) {
          throw new Error('S：node --check 失败 ' + p);
        }
        return crypto.createHash('sha256').update(buf).digest('hex');
      });
      ok(hashes[1] === hashes[0] && hashes[2] === hashes[0],
        'S：' + name + ' 三处 sha256 不一致：' + JSON.stringify(hashes));
    }
  }

  console.log('[bugfix_3018_check] PASS — F/G/H 与三处同步全部通过');
  process.exit(0);
}

run().catch(function (err) {
  console.error('[bugfix_3018_check] FAIL —', err && err.message ? err.message : err);
  if (failures) console.error('      failures=' + failures);
  process.exit(1);
});
