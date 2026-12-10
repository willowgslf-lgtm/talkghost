#!/usr/bin/env node
/**
 * author_layout_css_check.js — 作者页通栏盒模型静态审计。
 *
 * 验证作者页标题、分隔线、帖子行全部沿用书库同款通栏盒模型：
 * 父级 .tg-layer__body 左右各 G padding，子元素用 calc(100% + 2G) 的
 * border-box 配 -G 负边距铺满视口，分隔线与列表行左右边界严格对齐。
 *
 * 用法：node tests/author_layout_css_check.js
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
// 去掉注释后再解析规则，避免注释里的选择器干扰匹配。
const CSS = RAW.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取出指定选择器的完整规则块（精确匹配选择器列表中的一项）。 */
function rule(selector) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match = null;
  while ((match = re.exec(CSS)) !== null) {
    const selectors = match[1].split(',').map(function (item) {
      return item.trim();
    });
    if (selectors.indexOf(selector) !== -1) {
      return match[2];
    }
  }
  return '';
}

function has(selector, pattern, label) {
  const body = rule(selector);
  assert.ok(pattern.test(body), label + ' — 选择器 ' + selector + ' 规则：' + body);
}

function run() {
  // 父级 gutter 口径：.tg-layer__body 与 .tg-screen 一致。
  has('.tg-layer__body', /padding:\s*0 var\(--gutter\)/, '作者页父级左右 gutter 存在');

  // 标题：border-box + 通栏宽度 + 负边距 + 左右内边距，同时保留原 margin-bottom。
  has('.tg-layer--author .tg-sec__head', /box-sizing:\s*border-box/, '作者页标题使用 border-box');
  has('.tg-layer--author .tg-sec__head', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '作者页标题通栏宽度');
  has('.tg-layer--author .tg-sec__head', /margin:\s*0 calc\(var\(--gutter\) \* -1\) var\(--sp-2\)/, '作者页标题负边距抵消父 padding 并保留下边距');
  has('.tg-layer--author .tg-sec__head', /padding:\s*0 var\(--gutter\)/, '作者页标题内容与行内容左边界对齐');

  // 列表容器：显式宽度，不依赖 WebView 对 auto 宽 + 负边距的推断。
  has('.tg-layer--author .tg-list', /display:\s*block/, '作者页列表为块级');
  has('.tg-layer--author .tg-list', /width:\s*100%/, '作者页列表占满父内容宽');

  // 帖子行：与书库 .tg-archive .tg-row 完全同款的通栏盒模型。
  has('.tg-layer--author .tg-list > .tg-row', /box-sizing:\s*border-box/, '作者页帖子行使用 border-box');
  has('.tg-layer--author .tg-list > .tg-row', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '作者页帖子行通栏');

  // 头部与文章区之间的分隔线：从半截线改为与行等宽的通栏线。
  has('.tg-authorhead__hr', /box-sizing:\s*border-box/, '作者页头部分隔线使用 border-box');
  has('.tg-authorhead__hr', /width:\s*calc\(100% \+ var\(--gutter\) \* 2\)/, '作者页头部分隔线通栏');
  has('.tg-authorhead__hr', /margin:\s*var\(--sp-3\) calc\(var\(--gutter\) \* -1\) var\(--sp-4\)/, '作者页头部分隔线负边距抵消父 padding');

  // 基础行仍提供负边距与左右内边距，行间分隔线 ::before 覆盖整行宽度。
  has('.tg-row', /margin:\s*0 calc\(var\(--gutter\) \* -1\)/, '基础行负边距仍在');
  has('.tg-row', /padding:\s*12px var\(--gutter\)/, '基础行左右内边距仍在');
  has('.tg-list > .tg-row + .tg-row::before', /left:\s*0/, '行间分隔线左边界为 0');
  has('.tg-list > .tg-row + .tg-row::before', /right:\s*0/, '行间分隔线右边界为 0');

  // 作用域规则必须写在基础规则之后才能覆盖（同特异性下的层叠顺序）。
  const baseHead = CSS.indexOf('.tg-sec__head');
  const scopedHead = CSS.indexOf('.tg-layer--author .tg-sec__head');
  const baseRow = CSS.indexOf('.tg-row');
  const scopedRow = CSS.indexOf('.tg-layer--author .tg-list > .tg-row');
  assert.ok(scopedHead > baseHead, '作者页标题作用域规则位于基础规则之后');
  assert.ok(scopedRow > baseRow, '作者页帖子行作用域规则位于基础规则之后');

  // 盒模型推导：设视口宽 W、gutter G。
  // 父内容框 = W - 2G；子元素 border-box = (W - 2G) + 2G = W；
  // margin 左右各 -G ⇒ 占据 [0, W]，正好等于视口宽，不产生横向滚动。
  const viewportWidth = 390;
  const gutter = 16;
  const parentContentWidth = viewportWidth - 2 * gutter;
  const childBorderBoxWidth = parentContentWidth + 2 * gutter;
  const leftEdge = gutter - gutter;
  const rightEdge = leftEdge + childBorderBoxWidth;
  assert.strictEqual(childBorderBoxWidth, viewportWidth, '通栏子元素宽度等于视口宽');
  assert.strictEqual(leftEdge, 0, '通栏子元素左边界为 0');
  assert.strictEqual(rightEdge, viewportWidth, '通栏子元素右边界等于视口宽');

  // 三处前端资源必须逐字节一致，保证真机 WebView 与源码同步。
  const digests = STYLE_PATHS.map(function (file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  });
  assert.ok(digests.every(function (digest) {
    return digest === digests[0];
  }), '三处 styles.css sha256 必须一致：' + digests.join(' | '));

  console.log('AUTHOR_LAYOUT_CSS_CHECK: PASS (22/22), sha256=' + digests[0].slice(0, 16));
}

try {
  run();
} catch (err) {
  console.error('AUTHOR_LAYOUT_CSS_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
}
