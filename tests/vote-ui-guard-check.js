#!/usr/bin/env node
/**
 * vote-ui-guard-check.js — 评论/链接点赞 UI 防乱版断言（零依赖）。
 *
 * 检查 CSS 静态规则（独立类名 / 固定图标尺寸 / 字号缩放 / 长文本不溢出）
 * + 四份 styles.css 镜像一致 + 门控开启态 DOM 结构（不撞老类名、不挤老布局）。
 *
 * 用法：node tests/vote-ui-guard-check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const H = require('./vote-test-harness');

const ROOT = path.resolve(__dirname, '..');
const MARK = 'VOTE R1 评论点赞 / R2 链接点赞';
let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log('  PASS ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function rules(src) {
  const out = Object.create(null);
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m = re.exec(src);
  while (m) {
    const sel = String(m[1] || '').trim();
    if (sel && sel.charAt(0) !== '@') out[sel] = (out[sel] || '') + m[2];
    m = re.exec(src);
  }
  return out;
}

const CSS_PATHS = [
  'styles.css',
  'web/styles.css',
  'android/app/src/main/assets/public/styles.css',
  'ios/App/App/public/styles.css'
];
const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const idx = css.indexOf(MARK);
ok('A0 找到 VOTE 独立样式段', idx > 0);
const start = css.lastIndexOf('/*', idx);
const nextBlock = css.indexOf('/* ---- 消息评论定位', start);
const segment = css.slice(start, nextBlock > start ? nextBlock : undefined)
  .replace(/\/\*[\s\S]*?\*\//g, '');
const R = rules(segment);

ok('A1 无 column-count / columns 多列', !/column-count\s*:|columns\s*:/.test(segment));
ok('A2 无 float / position:absolute 横排逃逸',
  !/float\s*:\s*(left|right)|position\s*:\s*absolute/.test(segment));
ok('A3 不复用 .tg-notice / .tg-comment / .tg-grid4 承担新语义',
  !/\.tg-notice|\.tg-comment\b|\.tg-grid4/.test(segment));

const REQUIRED = [
  '.tg-cmtvote', '.tg-cmtvote__icon', '.tg-cmtvote__icon .icon', '.tg-cmtvote__count',
  '.tg-cmtvote.is-on', '.tg-cmtvote.is-pending',
  '.tg-link__vote', '.tg-link__vote-icon', '.tg-link__vote-icon .icon',
  '.tg-link__vote-count', '.tg-link__vote.is-on', '.tg-link__vote.is-pending'
];
const missing = REQUIRED.filter(function (s) { return !R[s]; });
ok('A4 12 条独立选择器全部就位', missing.length === 0, missing.join(','));
ok('A5 评论按钮 meta 右对齐（margin-left:auto）',
  /margin-left\s*:\s*auto/.test(R['.tg-cmtvote'] || ''));
ok('A6 图标固定 14px / 16px，不参与缩放',
  /width\s*:\s*14px/.test(R['.tg-cmtvote__icon .icon'] || '') &&
  /width\s*:\s*16px/.test(R['.tg-link__vote-icon .icon'] || ''));
ok('A7 文字字号随 --ui-scale 缩放',
  /calc\(11px\s*\*\s*var\(--ui-scale/.test(R['.tg-cmtvote'] || '') &&
  /calc\(11px\s*\*\s*var\(--ui-scale/.test(R['.tg-link__vote'] || ''));
ok('A8 计数容器 min-width:0 + overflow:hidden + ellipsis',
  /min-width\s*:\s*0/.test(R['.tg-cmtvote__count'] || '') &&
  /overflow\s*:\s*hidden/.test(R['.tg-cmtvote__count'] || '') &&
  /text-overflow\s*:\s*ellipsis/.test(R['.tg-link__vote-count'] || ''));
ok('A9 pending 态禁点防连点',
  /pointer-events\s*:\s*none/.test(R['.tg-cmtvote.is-pending'] || '') &&
  /pointer-events\s*:\s*none/.test(R['.tg-link__vote.is-pending'] || ''));

const segs = CSS_PATHS.map(function (p) {
  const text = fs.readFileSync(path.join(ROOT, p), 'utf8');
  const i = text.indexOf(MARK);
  if (i < 0) return '';
  const s = text.lastIndexOf('/*', i);
  const e = text.indexOf('/* ---- 消息评论定位', s);
  return text.slice(s, e > s ? e : undefined).replace(/\/\*[\s\S]*?\*\//g, '');
});
ok('A10 四份 styles.css 的 VOTE 段逐字节一致',
  segs.every(function (s) { return s === segs[0]; }),
  segs.map(function (s) { return s.length; }).join(' / '));

/* ---------- DOM 结构（门控开启） ---------- */
const h = H.createHarness({ addon: true, responder: function (p) {
  if (p.endpoint === 'getLinkVote') return { ok: true, status: 200, data: { isup: false, count: 4 } };
  return { ok: true, status: 200, data: null };
} });
const c = h.t().normalizeComment({
  comment_ID: 101748, comment_content: '超长评论文本'.repeat(40),
  comment_author: { id: 1371, name: '很长很长的昵称'.repeat(8) },
  __date: '2026-12-15 20:00:00', vote: { up: 99, down: 0, picked: false }
});
const cmtHTML = h.t().commentHTML(c, false);
ok('B1 门控开启：根 class="tg-comment" 精确形态仍为 1 处',
  (cmtHTML.match(/class="tg-comment"/g) || []).length === 1);
ok('B2 data-comment-id 一字不动', /data-comment-id="101748"/.test(cmtHTML));
ok('B3 点赞按钮挂在 meta 行内且右对齐类存在',
  /<div class="tg-comment__meta">[\s\S]*?class="tg-cmtvote[\s\S]*?<\/div>/.test(cmtHTML));
ok('B4 长昵称/长正文不溢出：正文仍走 tg-comment__text 折行类',
  /class="tg-comment__text"/.test(cmtHTML));
ok('B5 图标固定尺寸由独立 span 承载', /<span class="tg-cmtvote__icon">/.test(cmtHTML));

const l = h.t().normalizeLink({
  id: 60499, title: { rendered: '超长站点名'.repeat(30) },
  content: { rendered: '超长描述'.repeat(60) },
  link: 'https://www.talkghost.com/links/60499.html'
});
const linkHTML = h.t().linkCardHTML(l);
ok('B6 友链点赞按钮在 link__item 内、外链箭头之前',
  /class="tg-link__item"[\s\S]*?class="tg-link__vote[\s\S]*?class="tg-link__ext"/.test(linkHTML));
ok('B7 长名/长描述仍走原省略类',
  /class="tg-link__name"/.test(linkHTML) && /class="tg-link__desc"/.test(linkHTML));
ok('B8 不出现 .tg-notice 老类名', linkHTML.indexOf('tg-notice') < 0 && cmtHTML.indexOf('tg-notice') < 0);
ok('B9 图标尺寸固定由 .tg-link__vote-icon 承载', /<span class="tg-link__vote-icon">/.test(linkHTML));

console.log('\n=== VOTE UI GUARD：PASS=' + pass + ' FAIL=' + fail + ' ===');
if (fail > 0) process.exitCode = 1;
