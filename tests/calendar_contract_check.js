#!/usr/bin/env node
/**
 * calendar_contract_check.js — 日历签到 VM 契约校验（零依赖）。
 *
 * 用真实 fixture（tests/fixtures/mysign-card-2026-12.html）驱动：
 *   1. §3.1 calendarVM 字段契约 + 5 类状态渲染
 *   2. 月边界（上一月/下一月/超界只提示不请求）
 *   3. 缓存键 tg_calendar:<YYYY-MM>（TG.store 逻辑键 'calendar:<sm>'）
 *   4. 降级分支（no_site_cookie / no_cache / expired）绝不伪造格子
 *   5. 补签闭环（成功重新拉取、失败不乐观标记、busy 防重）
 *
 * 用法：node tests/calendar_contract_check.js
 * 退出：0 全通过；1 有失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'mysign-card-2026-12.html');
const CALENDAR_JS = path.join(ROOT, 'js', 'calendar.js');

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

function count(str, re) {
  const m = str.match(re);
  return m ? m.length : 0;
}

/* ------------------------------------------------------------------ 沙箱 TG */

const DATA = { calBusy: false };
const handlers = Object.create(null);
const storeData = Object.create(null);
const storeKeys = [];
const toasts = [];
const monthCalls = [];
const signCalls = [];

let monthVM = null;
let signReply = { ok: true, reason: '', message: '补签成功' };

const TG = {
  util: {
    esc: function (s) {
      return String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    },
    num: function (v) {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    },
    // 固定测试基准日，保证月边界断言确定性（不依赖机器时钟）。
    today: function () { return '2026-12-14'; },
    nowISO: function () { return new Date().toISOString(); },
    fmtHM: function (v) {
      const d = new Date(String(v || ''));
      if (Number.isNaN(d.getTime())) return '';
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    },
  },
  ui: {
    on: function (action, fn) { handlers[action] = fn; },
  },
  store: {
    get: function (key, fallback) {
      return Object.prototype.hasOwnProperty.call(storeData, key) ? storeData[key] : fallback;
    },
    set: function (key, value) {
      storeKeys.push(key);
      storeData[key] = value;
      return true;
    },
    del: function (key) { delete storeData[key]; },
  },
  state: {
    get: function (path) {
      return path.indexOf('.') < 0 ? DATA[path] : DATA[path.split('.')[0]];
    },
    set: function (patch) { Object.assign(DATA, patch || {}); },
  },
  bus: {
    on: function () {},
    emit: function () {},
  },
  env: {
    online: function () { return true; },
  },
  api: {
    calendar: {
      month: function (sm) {
        monthCalls.push(sm);
        return Promise.resolve({ ok: true, status: 200, data: monthVM });
      },
      sign: function (d, sm) {
        signCalls.push([d, sm]);
        return Promise.resolve(signReply);
      },
    },
  },
  toast: function (msg) { toasts.push(String(msg)); },
  profile: {
    update: function () {},
  },
};

const sandbox = { window: { TG: TG }, TG: TG, console: console, Promise: Promise, Date: Date };
vm.runInNewContext(fs.readFileSync(CALENDAR_JS, 'utf8'), sandbox, { filename: 'js/calendar.js' });

/* ------------------------------------------------- 从 fixture 构造 calendarVM */

const fixture = fs.readFileSync(FIXTURE, 'utf8');
const cardTag = /<div id="b2-mysign-card"[^>]*>/.exec(fixture);
if (!cardTag) {
  console.error('fixture 缺少 #b2-mysign-card');
  process.exit(1);
}
function attr(tag, name) {
  const m = new RegExp('\\b' + name + '="([^"]*)"').exec(tag);
  return m ? m[1] : '';
}
const sm = attr(cardTag[0], 'data-sm');
const nonce = attr(cardTag[0], 'data-nonce');
const ajax = attr(cardTag[0], 'data-ajax');

const days = [];
const cellRe = /<div class="([^"]*b2mys-cell[^"]*)"(?:\s+data-d="([^"]+)")?/g;
let cellMatch = cellRe.exec(fixture);
while (cellMatch) {
  const cls = cellMatch[1];
  const date = cellMatch[2] || '';
  let status = 'empty';
  if (/is-sign/.test(cls)) status = 'sign';
  else if (/is-miss/.test(cls)) status = 'miss';
  else if (/is-future/.test(cls)) status = 'future';
  days.push({
    date: date,
    status: status,
    cardable: /is-cardable/.test(cls),
    today: /is-today/.test(cls),
  });
  cellMatch = cellRe.exec(fixture);
}

monthVM = {
  sm: sm,
  available: true,
  reason: '',
  days: days,
  cards: 1,
  streak: 8,
  nonce: nonce,
  ajax: ajax,
  fetchedAt: new Date().toISOString(),
  stale: false,
  expired: false,
};

/* ------------------------------------------------------------------ 断言区 */

console.log('日历签到 VM 契约校验');
console.log('fixture: tests/fixtures/mysign-card-2026-12.html');

// 1) 字段契约 + fixture 解析
ok('fixture 月份=2026-12', sm === '2026-12', sm);
ok('fixture nonce/ajax 可提取', nonce.length > 0 && /admin-ajax\.php$/.test(ajax), nonce + ' / ' + ajax);
ok('fixture 5 类状态齐全',
  ['sign', 'miss', 'future', 'empty'].every(function (s) {
    return days.some(function (d) { return d.status === s; });
  }),
  'sign=' + count(JSON.stringify(days), /"sign"/g) +
  ' miss=' + count(JSON.stringify(days), /"miss"/g) +
  ' future=' + count(JSON.stringify(days), /"future"/g) +
  ' empty=' + count(JSON.stringify(days), /"empty"/g));
ok('fixture 1-6 漏签可补 / 7-14 已签 / 14 today / 15+ future',
  days.filter(function (d) { return d.status === 'miss' && d.cardable; }).length === 6 &&
  days.filter(function (d) { return d.status === 'sign'; }).length === 8 &&
  days.filter(function (d) { return d.today; }).length === 1 &&
  days.filter(function (d) { return d.status === 'future'; }).length === 17,
  'miss/cardable=' + days.filter(function (d) { return d.status === 'miss' && d.cardable; }).length +
  ' sign=' + days.filter(function (d) { return d.status === 'sign'; }).length +
  ' future=' + days.filter(function (d) { return d.status === 'future'; }).length);

// 2) 渲染：无 7 日格，5 类格子态可区分，future/empty 不可点
const html = TG.calendar.monthHTML(monthVM, {});
ok('不再出现旧 7 日格 tg-mission__days / tg-day',
  html.indexOf('tg-day') < 0 && html.indexOf('tg-mission__days') < 0);
ok('整月格子数=33（2 空占位 + 31 天）',
  count(html, /class="tg-cal__cell /g) === 33,
  'cells=' + count(html, /class="tg-cal__cell /g));
ok('已签/漏签/未来/空占位/今天 5 类 class 齐全',
  count(html, /is-sign/g) === 8 &&
  count(html, /is-miss/g) === 6 &&
  count(html, /is-future/g) === 17 &&
  count(html, /is-empty/g) === 2 &&
  count(html, /is-today/g) === 1,
  'sign=' + count(html, /is-sign/g) + ' miss=' + count(html, /is-miss/g) +
  ' future=' + count(html, /is-future/g) + ' empty=' + count(html, /is-empty/g) +
  ' today=' + count(html, /is-today/g));
ok('仅已签/漏签格子可点（14 个 data-action=cal-cell）',
  count(html, /data-action="cal-cell"/g) === 14,
  'clickable=' + count(html, /data-action="cal-cell"/g));
// 17 个 future 按钮 + 1 个越界的「下一月」导航 = 18；空占位是 <span> 无按钮。
ok('未来/越界控件 disabled 不可点，空占位无按钮',
  count(html, /disabled aria-disabled="true"/g) === 18 &&
  count(html, /<span class="tg-cal__cell is-empty"/g) === 2,
  'disabled=' + count(html, /disabled aria-disabled="true"/g) +
  ' empty-spans=' + count(html, /<span class="tg-cal__cell is-empty"/g));
ok('补签卡/连续天数来自站点值',
  html.indexOf('tg-cal__cards">1<') >= 0 && html.indexOf('tg-cal__streak">8<') >= 0);

// 3) 降级分支：available=false 绝不渲染格子
const offHtml = TG.calendar.monthHTML({
  sm: '2026-12', available: false, reason: 'no_site_cookie', days: [],
  cards: 0, streak: 0, nonce: '', ajax: '', fetchedAt: '', stale: false, expired: false,
}, {});
ok('no_site_cookie → 诚实文案且不伪造格子',
  offHtml.indexOf('无法同步站点签到历史') >= 0 && count(offHtml, /tg-cal__cell/g) === 0);
const emptyHtml = TG.calendar.monthHTML({
  sm: '2026-12', available: false, reason: 'no_cache', days: [],
  cards: 0, streak: 0, nonce: '', ajax: '', fetchedAt: '', stale: false, expired: false,
}, {});
ok('no_cache → 尚未同步签到数据且无格子',
  emptyHtml.indexOf('尚未同步签到数据') >= 0 && count(emptyHtml, /tg-cal__cell/g) === 0);
const expiredHtml = TG.calendar.monthHTML({
  sm: '2026-12', available: true, reason: '', days: days, cards: 1, streak: 8,
  nonce: '', ajax: '', fetchedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
  stale: true, expired: true,
}, {});
ok('expired → 24 小时提示 + 联网刷新',
  expiredHtml.indexOf('缓存已超过 24 小时') >= 0 && expiredHtml.indexOf('cal-reload') >= 0);

// 4) 缓存键（TG.store 逻辑键 calendar:<sm> → localStorage tg_calendar:<sm>）
TG.calendar.setMonth('2026-12');
TG.calendar.load('2026-12', true).then(function () {
  ok('缓存键逻辑名 calendar:2026-12（落盘 tg_calendar:2026-12）',
    storeKeys.indexOf('calendar:2026-12') >= 0,
    'keys=' + storeKeys.join(','));
  ok('load 命中 api.calendar.month(2026-12)', monthCalls.indexOf('2026-12') >= 0);

  // 5) 月边界
  const beforePrev = monthCalls.length;
  handlers['cal-prev']();
  ok('上一月 → 2026-11 且回源', monthCalls[monthCalls.length - 1] === '2026-11',
    'last=' + monthCalls[monthCalls.length - 1]);
  handlers['cal-next']();
  // 2026-12 可能命中新鲜缓存而不回源，故断言展示月份而非请求次数。
  ok('下一月 → 2026-12', TG.calendar.current() === '2026-12',
    'current=' + TG.calendar.current());
  const beforeOver = monthCalls.length;
  const toastBefore = toasts.length;
  handlers['cal-next']();
  ok('超界只提示不请求', monthCalls.length === beforeOver && toasts.length > toastBefore,
    'toast=' + toasts[toasts.length - 1]);

  // 6) 补签闭环：成功重新拉取；失败不乐观标记
  const monthBeforeSign = monthCalls.length;
  return TG.calendar.sign('2026-12-01').then(function (res) {
    ok('补签参数 d + sm 正确',
      signCalls.length === 1 && signCalls[0][0] === '2026-12-01' && signCalls[0][1] === '2026-12',
      JSON.stringify(signCalls[0] || []));
    ok('补签成功后重新拉取日历（不做本地乐观标记）',
      res.ok === true && monthCalls.length > monthBeforeSign,
      'monthCalls=' + monthCalls.length);
    ok('补签结束清除 busy', DATA.calBusy === false);

    signReply = { ok: false, reason: 'no_card', message: '补签卡不足' };
    const monthBeforeFail = monthCalls.length;
    return TG.calendar.sign('2026-12-02').then(function (failRes) {
      ok('no_card 文案正确',
        failRes.ok === false && failRes.reason === 'no_card' &&
        toasts.some(function (t) { return t.indexOf('补签卡不足') >= 0; }));
      ok('补签失败不重新拉取、不改变日历', monthCalls.length === monthBeforeFail);
      ok('补签失败也清除 busy', DATA.calBusy === false);

      console.log('\n汇总: PASS ' + pass + ' / FAIL ' + fail);
      if (fail) {
        failures.forEach(function (f) { console.log('  - ' + f); });
        process.exit(1);
      }
      process.exit(0);
    });
  });
}).catch(function (err) {
  console.error('校验异常：', err && err.stack ? err.stack : err);
  process.exit(1);
});
