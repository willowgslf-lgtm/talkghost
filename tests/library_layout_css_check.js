#!/usr/bin/env node
/**
 * library_layout_css_check.js — 书库页通栏盒模型静态审计。
 *
 * 验证 .tg-screen 内每个书库块级容器都是「父内容宽 + 左右 gutter」的 border-box，
 * 再用 -gutter 负边距抵消父级 padding：因此分隔线与列表行同宽且不会产生横向滚动。
 *
 * 用法：node tests/library_layout_css_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const CSS = fs.readFileSync(path.resolve(__dirname, '..', 'styles.css'), 'utf8');

/** 取出指定选择器的完整规则块。 */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped + '\\s*\\{([^}]*)\\}');
  const m = CSS.match(re);
  return m ? m[1] : '';
}

function has(selector, pattern, label) {
  const body = rule(selector);
  assert.ok(pattern.test(body), label + ' — 选择器 ' + selector + ' 规则：' + body);
}

function run() {
  has('.tg-screen', /padding:\s*0 var\(--gutter\)/, '页面左右 gutter 存在');
  has('.tg-sec--cats', /display:\s*block/, '分类区块为块级');
  has('.tg-sec--cats', /width:\s*100%/, '分类区块占满父内容宽');
  has('.tg-cats', /box-sizing:\s*border-box/, '分类网格使用 border-box');
  has('.tg-cats', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '分类网格通栏宽度');
  has('.tg-cats', /margin:\s*0 calc\(var\(--gutter\) \* -1\)/, '分类网格负边距抵消父 padding');
  has('.tg-cat', /box-sizing:\s*border-box/, '分类格包含 1px 分隔线在宽度内');
  has('.tg-filterbar', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '筛选条通栏');
  has('.tg-archive', /width:\s*100%/, '归档容器占满父内容宽');
  has('.tg-month', /box-sizing:\s*border-box/, '月份头使用 border-box');
  has('.tg-month', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '月份头通栏（分隔线与行等宽）');
  has('.tg-month', /margin:\s*0 calc\(var\(--gutter\) \* -1\)/, '月份头负边距抵消父 padding');
  has('.tg-archive .tg-list', /width:\s*100%/, '归档列表占满父内容宽');
  has('.tg-archive .tg-row', /box-sizing:\s*border-box/, '归档列表行使用 border-box');
  has('.tg-archive .tg-row', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '归档列表行通栏');

  // 盒模型推导：设视口宽 W、gutter G。
  // .tg-screen 内容框 = W - 2G；子块 border-box = (W - 2G) + 2G = W；
  // margin 左右各 -G ⇒ 占据 [0, W]，正好等于视口宽，不产生横向滚动。
  console.log('LIBRARY_LAYOUT_CSS_CHECK: PASS (15/15)');
}

try {
  run();
} catch (err) {
  console.error('LIBRARY_LAYOUT_CSS_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
}
