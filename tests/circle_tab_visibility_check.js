#!/usr/bin/env node
/**
 * circle_tab_visibility_check.js — 灵异圈 Tab「数据全对但一片空白」的根因回归测试。
 *
 * 真实根因（真实浏览器 CDP 抓到）：js/views.js 的 activate() 写死四个 Tab，
 * 漏掉 circle。切到灵异圈时 #screen-circle 永远拿不到 is-active，
 * 而 CSS `.tg-screen{display:none}` / `.tg-screen.is-active{display:block}`
 * 使已渲染的 11 条动态完全不可见——用户体感就是「灵异圈加载不出来」。
 *
 * 本测试用 Node vm 加载真实 js/views.js（不是复制逻辑）：
 *   1. 正向：activate('circle') 后五个 screen 中只有 circle 带 is-active；
 *   2. 反向：把源码换回旧四 Tab 列表，circle 拿不到 is-active（证明用例有效）；
 *   3. 三处前端资源（根 / web / android assets）views.js 必须逐字节一致。
 *
 * 用法：node tests/circle_tab_visibility_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const VIEWS_PATH = path.join(ROOT, 'js', 'views.js');
const COPIES = [
  path.join(ROOT, 'js', 'views.js'),
  path.join(ROOT, 'web', 'js', 'views.js'),
  path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'js', 'views.js'),
];
const SCREENS = ['discover', 'library', 'saved', 'me', 'circle'];

/** 构造带 classList.toggle 记录的最小 DOM 沙箱，并加载给定 views.js 源码。 */
function loadViews(source) {
  const elements = {};
  SCREENS.forEach(function (name) {
    const classes = new Set();
    elements['screen-' + name] = {
      id: 'screen-' + name,
      classList: {
        contains: function (c) { return classes.has(c); },
        toggle: function (c, force) {
          if (force) classes.add(c);
          else classes.delete(c);
        },
      },
    };
  });
  const TG = {
    util: { esc: function (s) { return String(s); }, icon: function () { return ''; } },
    ui: { on: function () {} },
    bus: { on: function () {} },
  };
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
    RegExp: RegExp,
    window: { TG: TG, matchMedia: function () { return { matches: false }; } },
    document: { getElementById: function (id) { return elements[id] || null; } },
    TG: TG,
  };
  vm.runInNewContext(source, sandbox, { filename: 'views.js' });
  assert(sandbox.TG && sandbox.TG.views, 'views.js 未挂载 TG.views');
  return { TG: sandbox.TG, elements: elements };
}

/** 断言 activate('circle') 的可见性结果。 */
function assertActivation(source, circleShouldBeActive) {
  const h = loadViews(source);
  h.TG.views.activate('circle');
  SCREENS.forEach(function (name) {
    const active = h.elements['screen-' + name].classList.contains('is-active');
    if (name === 'circle') {
      assert.strictEqual(active, circleShouldBeActive,
        'circle 的 is-active 期望 ' + circleShouldBeActive + '，实际 ' + active);
    } else {
      assert.strictEqual(active, false, name + ' 不应带 is-active');
    }
  });
}

function main() {
  const source = fs.readFileSync(VIEWS_PATH, 'utf8');

  // 1. 正向：修复版必须激活 circle
  assertActivation(source, true);
  console.log('PASS  修复版 activate("circle") → #screen-circle 拿到 is-active');

  // 2. 反向：换回旧四 Tab 列表，用例必须能捕获 bug
  const oldSource = source.replace(
    /Object\.keys\(mounted\)\.forEach\(function \(name\) \{/,
    "['discover', 'library', 'saved', 'me'].forEach(function (name) {"
  );
  assert.notStrictEqual(oldSource, source, '反向替换未生效，测试用例失效');
  assertActivation(oldSource, false);
  console.log('PASS  反向用例：旧四 Tab 列表确实让 circle 缺失 is-active（用例有效）');

  // 3. 三处同步
  const hashes = COPIES.map(function (p) {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  });
  assert(new Set(hashes).size === 1, '三处 views.js 不一致：' + JSON.stringify(hashes));
  console.log('PASS  三处 views.js sha256 一致：' + hashes[0]);

  console.log('\nIS_PASS: YES — 灵异圈 Tab 可见性根因已修复且有回归覆盖');
}

main();
