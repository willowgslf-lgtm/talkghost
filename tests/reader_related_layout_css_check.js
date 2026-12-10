#!/usr/bin/env node
/**
 * reader_related_layout_css_check.js — 阅读页相关故事区域实底静态审计。
 *
 * 验证：照片模式下 .tg-reader__body 是半透明 --photo-panel，文末相关故事行
 * 必须实底，否则照片会透过 transparent 的 .tg-row 导致文字与照片叠在一起
 * 看不清。规则必须限定 .tg-layer--reader 作用域，不能误伤书库页 / 作者页，
 * 也不能改动正文 .tg-reader__text 的半透明面板（照片氛围是产品特性）。
 *
 * 同时校验三处前端资源（根目录 / web / android assets）逐字节一致，
 * 保证真机 WebView 加载到的 CSS 与源码同步。
 *
 * 用法：node tests/reader_related_layout_css_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const STYLE_PATHS = [
  path.join(ROOT, 'styles.css'),
  path.join(ROOT, 'web', 'styles.css'),
  path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'styles.css')
];

const RAW = fs.readFileSync(STYLE_PATHS[0], 'utf8');
// 去掉注释后再解析规则，避免注释里提到的选择器干扰匹配。
const CSS = RAW.replace(/\/\*[\s\S]*?\*\//g, '');

/** 断言计数，用于最终输出 PASS(x/x)。 */
let checks = 0;

/** 取出指定选择器的完整规则块（精确匹配选择器列表中的一项）。 */
function rule(selector) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match = null;
  while ((match = re.exec(CSS)) !== null) {
    const selectors = match[1].split(',').map(function (item) {
      return item.trim();
    });
    if (selectors.indexOf(selector) !== -1) return match[2];
  }
  return '';
}

function has(selector, pattern, label) {
  checks += 1;
  const body = rule(selector);
  assert.ok(pattern.test(body), label + ' — 选择器 ' + selector + ' 规则：' + body);
}

function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}

function run() {
  // --- 1. 基础状态确认：正文面板半透明、相关故事基础行透明 ---
  has('.tg-reader__scroll.has-photo .tg-reader__body',
    /background:\s*var\(--photo-panel\)/,
    '照片模式正文面板使用半透明 --photo-panel（产品特性，不改动）');
  has('.tg-row', /background:\s*transparent/, '基础行仍是 transparent（其它页面不受影响）');

  // --- 2. 核心修复：阅读页相关故事行实底 ---
  has('.tg-layer--reader .tg-sec--related .tg-row',
    /background:\s*var\(--surface\)/,
    '阅读页相关故事行实底 --surface，照片无法透过');
  ok(!/transparent/.test(rule('.tg-layer--reader .tg-sec--related .tg-row')),
    '阅读页相关故事行背景不是 transparent');

  // --- 3. 同作用域文末区块（社交条 / 作者卡 / 相关故事区块）实底 ---
  ['.tg-layer--reader .tg-social',
    '.tg-layer--reader .tg-authorcard',
    '.tg-layer--reader .tg-sec--related'].forEach(function (selector) {
    has(selector, /background:\s*var\(--surface\)/, '文末区块 ' + selector + ' 实底');
  });

  // --- 4. 按压反馈与分隔线 ---
  has('.tg-layer--reader .tg-sec--related .tg-row:active',
    /background:\s*var\(--surface-3\)/,
    '相关故事行按压态有可见反馈（--surface-3）');
  has('.tg-layer--reader .tg-sec--related .tg-list > .tg-row + .tg-row::before',
    /background:\s*var\(--line\)/,
    '实底背景下行间 1px 分隔线仍可见');

  // --- 5. 隔离性：作用域规则位于基础规则之后，且正文不受影响 ---
  const baseRowIdx = CSS.indexOf('.tg-row {');
  const scopedRowIdx = CSS.indexOf('.tg-layer--reader .tg-sec--related .tg-row {');
  ok(baseRowIdx >= 0 && scopedRowIdx > baseRowIdx,
    '作用域规则位于基础 .tg-row 规则之后，层叠顺序正确');

  // 正文 .tg-reader__text 不得被任何实底规则覆盖（照片氛围保留）。
  const textRule = rule('.tg-reader__text');
  ok(textRule.length > 0 && !/background/.test(textRule),
    '正文 .tg-reader__text 未被加实底，半透明面板/照片氛围保留');

  // 书库页 / 作者页列表行不得出现 reader 作用域的实底覆盖。
  const libraryRow = rule('.tg-archive .tg-row');
  const authorRow = rule('.tg-layer--author .tg-list > .tg-row');
  ok(!/var\(--surface\)/.test(libraryRow + authorRow),
    '书库页 / 作者页列表行未被加实底，作用域不误伤其它页面');

  // --- 6. 三处前端资源 sha256 一致 ---
  const digests = STYLE_PATHS.map(function (file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  });
  ok(digests.every(function (digest) {
    return digest === digests[0];
  }), '三处 styles.css sha256 必须一致：' + digests.join(' | '));

  console.log('READER_RELATED_LAYOUT_CSS_CHECK: PASS (' + checks + '/' + checks +
    '), sha256=' + digests[0].slice(0, 16));
}

try {
  run();
} catch (err) {
  console.error('READER_RELATED_LAYOUT_CSS_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
}
