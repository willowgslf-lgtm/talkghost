#!/usr/bin/env node
/**
 * bookmark_active_check.js — 收藏按钮红色激活态 + 全站即时刷新验证。
 *
 * 1) 静态检查 styles.css：默认态不变，激活态统一用 --danger 且图标填充。
 * 2) 用 Node 加载真实 js/reader.js：模拟点击/清空收藏，验证阅读页图标按钮、
 *    文末社交按钮、信息流卡片按钮的 class / 文案 / aria-pressed 即时更新。
 *
 * 用法：node tests/bookmark_active_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const READER = path.join(ROOT, 'js', 'reader.js');

/** 取出选择器对应的规则体。 */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = CSS.match(new RegExp(escaped + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : '';
}

function checkCSS() {
  const themeCount = (CSS.match(/--danger:\s*#[0-9A-Fa-f]{6}/g) || []).length;
  assert.ok(themeCount >= 2, '暗色/浅色主题都要定义 --danger');

  // 默认态保持不变
  assert.ok(/color:\s*var\(--text-2\)/.test(rule('.tg-social__btn')), '社交按钮默认仍是次级灰');
  assert.ok(/color:\s*var\(--text\)/.test(rule('.tg-iconbtn')), '图标按钮默认仍是主文字色');
  assert.ok(/color:\s*var\(--text-3\)/.test(rule('.tg-post__act')), '信息流动作默认仍是三级灰');

  // 激活态红色 + 填充
  assert.ok(/color:\s*var\(--danger\)/.test(rule('.tg-iconbtn.is-saved')), '图标按钮收藏态变主题红');
  assert.ok(/fill:\s*currentColor/.test(rule('.tg-iconbtn.is-saved .icon')), '图标按钮收藏态填充书签');
  assert.ok(/background:\s*var\(--danger\)/.test(rule('.tg-social__btn.is-active')), '文末收藏按钮红底');
  assert.ok(/color:\s*var\(--accent-text\)/.test(rule('.tg-social__btn.is-active')), '文末收藏按钮白字');
  assert.ok(/fill:\s*currentColor/.test(rule('.tg-social__btn.is-active .icon')), '文末收藏按钮填充图标');
  assert.ok(/color:\s*var\(--danger\)/.test(rule('.tg-post__act.is-active')), '信息流激活态主题红');
  assert.ok(/color:\s*var\(--danger\)/.test(rule('.tg-post__act[data-action="bookmark"].is-active')),
    '信息流收藏按钮主题红');
  assert.ok(/fill:\s*currentColor/.test(rule('.tg-post__act[data-action="bookmark"].is-active .icon')),
    '信息流收藏按钮填充图标');
}

/** 造一个带 classList / querySelector 的假按钮。 */
function makeButton(cls, id, withLabel) {
  const set = new Set(String(cls || '').split(/\s+/).filter(Boolean));
  const label = withLabel ? { textContent: '收藏' } : null;
  return {
    attrs: { 'data-id': id, 'data-action': 'bookmark' },
    classList: {
      contains: function (name) { return set.has(name); },
      toggle: function (name, on) { if (on) set.add(name); else set.delete(name); },
      _set: set
    },
    getAttribute: function (name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    setAttribute: function (name, value) { this.attrs[name] = value; },
    querySelector: function () { return label; },
    label: label
  };
}

function loadReader(buttons) {
  const uiHandlers = {};
  const busHandlers = {};
  const saved = new Set();
  const toasts = [];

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
    Set: Set,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    document: {
      createElement: function () { return { style: {}, classList: { add: function () {} } }; },
      querySelectorAll: function (sel) {
        return sel.indexOf('[data-action="bookmark"]') >= 0 ? buttons : [];
      },
      addEventListener: function () {},
      body: { appendChild: function () {}, removeChild: function () {} }
    }
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = function () {};
  sandbox.window.matchMedia = function () { return { matches: false }; };
  sandbox.window.TG = {
    util: {
      esc: function (s) { return String(s === undefined || s === null ? '' : s); },
      icon: function () { return ''; },
      num: function (v) { const n = Number(v); return Number.isFinite(n) ? n : null; },
      clamp: function (v, a, b) { return Math.min(b, Math.max(a, v)); },
      fmtDate: function () { return ''; },
      raf: function (fn) { return setTimeout(fn, 0); }
    },
    ui: {
      on: function (name, fn) { uiHandlers[name] = fn; },
      layer: function () { return null; },
      avatar: function () { return ''; },
      row: {},
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } }
    },
    bus: {
      on: function (name, fn) { busHandlers[name] = fn; },
      emit: function (name, payload) {
        const fn = busHandlers[name];
        if (fn) fn(payload);
      }
    },
    state: { get: function () { return null; }, set: function () {} },
    data: {
      isSaved: function (id) { return saved.has(String(id)); },
      toggleSaved: function (id) {
        const k = String(id);
        if (saved.has(k)) { saved.delete(k); return false; }
        saved.add(k);
        return true;
      },
      byId: function () { return null; }
    },
    api: {}, media: {}, player: {}, social: {},
    toast: function (msg) { toasts.push(String(msg)); }
  };

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(READER, 'utf8'), sandbox, { filename: READER });
  return { uiHandlers: uiHandlers, busHandlers: busHandlers, saved: saved, toasts: toasts };
}

function run() {
  checkCSS();

  // 阅读页图标按钮 / 文末社交按钮 / 信息流卡片按钮 / 其它文章按钮
  const bar = makeButton('tg-iconbtn', 'a1', false);
  const social = makeButton('tg-social__btn', 'a1', true);
  const feed = makeButton('tg-post__act', 'a1', true);
  const other = makeButton('tg-post__act', 'a2', true);
  const buttons = [bar, social, feed, other];
  const app = loadReader(buttons);

  // 点击收藏：全站同 id 按钮立即变红，其它文章不受影响
  app.uiHandlers['bookmark']({ getAttribute: function () { return 'a1'; } });
  assert.ok(bar.classList.contains('is-saved'), '阅读页图标按钮应加 is-saved');
  assert.ok(social.classList.contains('is-active'), '文末社交按钮应加 is-active');
  assert.ok(feed.classList.contains('is-active'), '信息流卡片按钮应加 is-active（旧版漏掉）');
  assert.ok(!other.classList.contains('is-active'), '其它文章的按钮不应被误改');
  assert.strictEqual(social.label.textContent, '已收藏', '文末按钮文案应变已收藏');
  assert.strictEqual(feed.label.textContent, '已收藏', '信息流按钮文案应变已收藏');
  assert.strictEqual(feed.getAttribute('aria-pressed'), 'true', '应同步无障碍状态');
  assert.ok(app.toasts.some(function (t) { return t.indexOf('已收藏') >= 0; }), '应有已收藏 toast');

  // 再点一次：全部恢复默认态
  app.uiHandlers['bookmark']({ getAttribute: function () { return 'a1'; } });
  assert.ok(!bar.classList.contains('is-saved') && !social.classList.contains('is-active') &&
    !feed.classList.contains('is-active'), '取消收藏后所有按钮恢复默认态');
  assert.strictEqual(feed.label.textContent, '收藏', '取消后文案恢复收藏');

  // 清空收藏（id 为空）：按真实数据重算所有按钮
  app.saved.add('a2');
  app.busHandlers['tg:bookmarks']({ id: '', saved: false });
  assert.ok(other.classList.contains('is-active'), '清空事件中仍按数据保留已收藏项');
  assert.ok(!feed.classList.contains('is-active'), '未收藏项保持默认态');

  console.log('BOOKMARK_ACTIVE_CHECK: PASS (CSS 12 + JS 3 组)');
}

try {
  run();
} catch (err) {
  console.error('BOOKMARK_ACTIVE_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
}
