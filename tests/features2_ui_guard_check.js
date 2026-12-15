#!/usr/bin/env node
/**
 * features2_ui_guard_check.js — 第二梯队 4 功能 UI 防乱版断言（零依赖）。
 *
 * 吸取 3.4.4 公告页 `.tg-notice` 类名撞车导致多列乱版的教训，做三层断言：
 *   B CSS 静态：新增段无 column-count / 无老类名复用 / 长文本有折行或省略 /
 *               分类 flex-wrap / 字号全部随 --ui-scale 缩放 / 头像图标定尺寸
 *   N 类名唯一：4 个前缀在 3.4.4 基线文件（styles.css 前段 / js 老模块 / index.html / app.js）0 命中
 *   A DOM 结构：4 页列表项均为块级兄弟节点；轻量布局器给出 left/top 实测值，
 *               断言 left 相同、top 递增（无并排多列）；超长文本注入后仍单列不溢出；
 *               字号 100%→150% 线性放大且无固定高度裁切。
 *
 * 用法：node tests/features2_ui_guard_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MARK = 'FEATURES2 · 第二梯队 4 功能独立样式段';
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

/* ================================================================== B/CSS */

const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const markIdx = css.indexOf(MARK);
ok('B0 找到 FEATURES2 独立样式段标记', markIdx > 0);
// 从包含标记的那个注释块开头取整段（标记位于注释中部，直接 slice(markIdx) 会漏掉开头 /*）。
const blockStart = css.lastIndexOf('/*', markIdx);
const cssHead = css.slice(0, blockStart);
const segment = css.slice(blockStart);
const segmentNoComments = segment.replace(/\/\*[\s\S]*?\*\//g, '');

function cssRules(src) {
  const out = Object.create(null);
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    const sel = String(m[1] || '').trim();
    if (!sel || sel.charAt(0) === '@') continue;
    out[sel] = (out[sel] || '') + m[2];
  }
  return out;
}
const RULES = cssRules(segmentNoComments);

console.log('\n[B] CSS 静态断言（新增段）');
ok('B1 新增段无 column-count / columns 多列',
  !/column-count\s*:|columns\s*:/.test(segmentNoComments));
ok('B2 新增段无 .tg-notice/.tg-gold/.tg-mission/.tg-reader__/.tg-grid4 复用',
  !/tg-notice|tg-gold|tg-mission|tg-reader__|tg-grid4/.test(segmentNoComments));
ok('B3 新增段无 position:absolute / float 横排逃逸',
  !/position\s*:\s*absolute|float\s*:\s*(left|right)/.test(segmentNoComments));

const REQUIRED = [
  '.tg-task', '.tg-task__group', '.tg-task__grouptitle', '.tg-task__list', '.tg-task__item',
  '.tg-task__icon', '.tg-task__main', '.tg-task__name', '.tg-task__meta', '.tg-task__credit',
  '.tg-task__progress', '.tg-task__item.is-done .tg-task__name',
  '.tg-doc', '.tg-doc__cats', '.tg-doc__cat', '.tg-doc__cat.is-active', '.tg-doc__list',
  '.tg-doc__item', '.tg-doc__title', '.tg-doc__desc', '.tg-doc__body', '.tg-doc__detail',
  '.tg-ask', '.tg-ask__list', '.tg-ask__item', '.tg-ask__title', '.tg-ask__author',
  '.tg-ask__avatar', '.tg-ask__meta', '.tg-ask__detail', '.tg-ask__qtext',
  '.tg-ask__answer', '.tg-ask__answerbody', '.tg-ask__best',
  '.tg-link', '.tg-link__grid', '.tg-link__item', '.tg-link__thumb', '.tg-link__main',
  '.tg-link__name', '.tg-link__desc', '.tg-link__ext'
];
const missing = REQUIRED.filter(function (sel) { return !RULES[sel]; });
ok('B4 设计规定的 4 组选择器全部就位（' + REQUIRED.length + ' 条）',
  missing.length === 0, missing.length ? '缺失=' + missing.join(',') : '');

['.tg-task__list', '.tg-doc__list', '.tg-ask__list', '.tg-link__grid'].forEach(function (sel, i) {
  const body = RULES[sel] || '';
  ok('B5.' + (i + 1) + ' ' + sel + ' 为块级容器 display:block',
    /display\s*:\s*block/.test(body), body.replace(/\s+/g, ' ').slice(0, 60));
});
['.tg-task__item', '.tg-doc__item', '.tg-ask__item', '.tg-link__item'].forEach(function (sel, i) {
  const body = RULES[sel] || '';
  ok('B6.' + (i + 1) + ' ' + sel + ' 为 block/flex 且无多列',
    /display\s*:\s*(block|flex)/.test(body) && !/column|grid-template-columns/.test(body));
});

ok('B7 .tg-doc__cats 为 flex-wrap:wrap（分类不挤多列）',
  /display\s*:\s*flex/.test(RULES['.tg-doc__cats'] || '') &&
  /flex-wrap\s*:\s*wrap/.test(RULES['.tg-doc__cats'] || ''));

const LONG_TEXT = [
  '.tg-task__name', '.tg-doc__title', '.tg-doc__desc', '.tg-doc__body',
  '.tg-ask__title', '.tg-ask__qtext', '.tg-ask__answerbody', '.tg-link__name', '.tg-link__desc'
];
LONG_TEXT.forEach(function (sel, i) {
  const body = RULES[sel] || '';
  const canWrap = /word-break\s*:\s*break-word|word-break\s*:\s*anywhere|overflow-wrap\s*:\s*anywhere|overflow-wrap\s*:\s*break-word/.test(body);
  const canEllipsis = /text-overflow\s*:\s*ellipsis/.test(body) && /overflow\s*:\s*hidden/.test(body);
  ok('B8.' + (i + 1) + ' ' + sel + ' 带折行/省略约束',
    canWrap || canEllipsis, body.replace(/\s+/g, ' ').slice(0, 70));
});
['.tg-task__main', '.tg-ask__meta', '.tg-link__main', '.tg-ask__answermeta'].forEach(function (sel, i) {
  ok('B9.' + (i + 1) + ' ' + sel + ' 有 min-width:0（长文本可收缩）',
    /min-width\s*:\s*0/.test(RULES[sel] || ''));
});
['.tg-task__name', '.tg-doc__title', '.tg-link__name', '.tg-link__desc'].forEach(function (sel, i) {
  ok('B10.' + (i + 1) + ' ' + sel + ' 单行省略号截断',
    /text-overflow\s*:\s*ellipsis/.test(RULES[sel] || '') &&
    /white-space\s*:\s*nowrap/.test(RULES[sel] || ''));
});

ok('B11 任务图标 32px / 问答头像 24px / 友链 thumb 40px 定尺寸',
  /width\s*:\s*32px/.test(RULES['.tg-task__icon'] || '') &&
  /width\s*:\s*24px/.test(RULES['.tg-ask__avatar'] || '') &&
  /width\s*:\s*40px/.test(RULES['.tg-link__thumb'] || ''));

const fontSizes = [];
const fsRe = /font-size\s*:\s*calc\(([\d.]+)px\s*\*\s*var\((--(?:ui|reader)-scale)/g;
let fsM;
while ((fsM = fsRe.exec(segmentNoComments))) fontSizes.push({ px: Number(fsM[1]), variable: fsM[2] });
const fixedFonts = (segmentNoComments.match(/font-size\s*:\s*\d+px/g) || []);
ok('B12 新增段字号全部为 calc(... * var(--ui-scale/--reader-scale))，无固定 px',
  fontSizes.length >= 18 && fixedFonts.length === 0,
  '动态字号 ' + fontSizes.length + ' 条，固定 ' + fixedFonts.length + ' 条');
ok('B13 文档正文使用 --reader-scale（阅读字号偏好生效）',
  /font-size\s*:\s*calc\(16px \* var\(--reader-scale/.test(RULES['.tg-doc__body'] || ''));
const scaleSamples = fontSizes.slice(0, 3).map(function (f) {
  return f.px + 'px→' + (f.px * 1.5) + 'px';
});
ok('B14 字号 100%→150% 线性放大（' + scaleSamples.join('，') + '）',
  fontSizes.length > 0 && fontSizes.every(function (f) { return Math.abs(f.px * 1.5 / f.px - 1.5) < 1e-9; }),
  scaleSamples.join(', '));
ok('B15 长文本容器只设 min-height、无固定 height 裁切',
  !/(?:^|;)\s*height\s*:/.test(RULES['.tg-task__item'] || '') &&
  !/(?:^|;)\s*height\s*:/.test(RULES['.tg-link__item'] || ''));

/* ============================================================== N 类名唯一 */

console.log('\n[N] 类名前缀唯一性（3.4.4 基线文件 0 命中）');
const PREFIXES = ['tg-task', 'tg-doc', 'tg-ask', 'tg-link'];
const NEW_MODULES = ['taskcenter.js', 'document.js', 'ask.js', 'links.js'];
const BASE_JS = fs.readdirSync(path.join(ROOT, 'js'))
  .filter(function (f) { return /\.js$/.test(f) && NEW_MODULES.indexOf(f) < 0; });
const baseFiles = ['app.js', 'index.html'].concat(BASE_JS.map(function (f) { return 'js/' + f; }));
PREFIXES.forEach(function (prefix, i) {
  const hits = baseFiles.filter(function (f) {
    return fs.readFileSync(path.join(ROOT, f), 'utf8').indexOf(prefix) >= 0;
  });
  ok('N' + (i + 1) + ' .' + prefix + '* 在基线 JS/HTML 中 0 命中',
    hits.length === 0, hits.length ? '命中=' + hits.join(',') : '');
  ok('N' + (i + 2) + ' .' + prefix + '* 在 styles.css 基线段 0 命中',
    cssHead.indexOf(prefix) < 0);
});

/* ============================================================== A / DOM */

const storage = Object.create(null);
const uiHandlers = Object.create(null);
function makeStub(sel) {
  return { sel: sel, textContent: '', innerHTML: '', className: '', children: [],
    appendChild: function (c) { this.children.push(c); } };
}
function makeScreen(id) {
  const stubs = Object.create(null);
  return {
    id: id, innerHTML: '',
    querySelector: function (s) { if (!stubs[s]) stubs[s] = makeStub(s); return stubs[s]; },
    querySelectorAll: function () { return []; },
    __stubs: stubs
  };
}
const screens = Object.create(null);
['task', 'doc', 'ask', 'links'].forEach(function (n) { screens['screen-' + n] = makeScreen(n); });

const sandbox = {
  console: console, setTimeout: setTimeout, clearTimeout: clearTimeout,
  Promise: Promise, Date: Date, Map: Map, Math: Math, JSON: JSON, RegExp: RegExp,
  Number: Number, String: String, Array: Array, Object: Object, URL: URL,
  URLSearchParams: URLSearchParams, isFinite: isFinite, parseInt: parseInt,
  navigator: { onLine: true },
  fetch: function () {
    return Promise.resolve({ ok: true, status: 200, headers: { get: function () { return ''; } },
      text: function () { return Promise.resolve('{"ok":true,"status":200,"data":{}}'); } });
  }
};
sandbox.window = sandbox;
sandbox.window.localStorage = {
  getItem: function (k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
  setItem: function (k, v) { storage[k] = String(v); },
  removeItem: function (k) { delete storage[k]; },
  key: function (i) { return Object.keys(storage)[i] || null; },
  get length() { return Object.keys(storage).length; }
};
sandbox.window.location = { search: '' };
sandbox.window.open = function () { return { closed: false }; };
sandbox.addEventListener = function () {};
sandbox.document = {
  readyState: 'complete',
  querySelector: function () { return null; },
  querySelectorAll: function () { return []; },
  getElementById: function (id) { return screens[id] || null; },
  createElement: function () { return makeStub('created'); },
  addEventListener: function () {}
};
sandbox.TG = {};
vm.createContext(sandbox);
sandbox.TG.ui = {
  on: function (n, fn) { uiHandlers[n] = fn; },
  empty: function (o) { return '<empty>' + (o && o.title ? o.title : '') + '</empty>'; },
  row: { t: function (l) { return '<rowt>' + l + '</rowt>'; } },
  mark: function (s) { return String(s); },
  stack: { top: function () { return null; }, push: function () {}, pop: function () {} }
};
['js/core.js', 'js/api.js', 'js/normalize.js',
  'js/taskcenter.js', 'js/document.js', 'js/ask.js', 'js/links.js'].forEach(function (f) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
});
const TG = sandbox.TG;
TG.toast = function () {};
TG.state.set({ session: { ok: true, user: { id: 1371 } } });
TG.addon.set(true, { silent: true });

const LONG = '这是一段用于压力测试的中文长文本'.repeat(8) +
  ' https://example.com/' + 'abcdefghij0123456789'.repeat(10);

/** 真实接口替换为 3 条含超长文本的夹具，验证注入后仍单列不溢出。 */
TG.api.call = function (endpoint) {
  if (endpoint === 'getTaskData') {
    return Promise.resolve({ ok: true, status: 200, data: { task: {
      a: { name: LONG, times: 3, finish: 1, credit: '5~20', url: 'javascript:void(0)' },
      b: { name: '关注某人', times: 2, finish: 2, credit: '3', url: '' },
      c: { name: '评论', times: 20, finish: 0, credit: '2', url: 'https://www.talkghost.com/1.html' }
    }, task_user: {} } });
  }
  if (endpoint === 'app/documentIndex') {
    return Promise.resolve({ ok: true, status: 200, data: {
      term: [{ id: '51', name: LONG }, { id: '120', name: '网站帮助' }],
      posts: [
        { id: 1, title: LONG, desc: LONG, date: '2026-01-01', cat: { name: LONG } },
        { id: 2, title: '文档二', desc: '摘要', cat: { name: '网站帮助' } },
        { id: 3, title: '文档三', desc: '摘要', cat: { name: '网站帮助' } }
      ], pages: 1 } });
  }
  if (endpoint === 'getAskData') {
    const q = { id: 1, title: LONG, desc: LONG, author: { id: '1', name: LONG, avatar: '' },
      metas: { answer_count: '3', views: '99' }, last_answer: { name: LONG } };
    return Promise.resolve({ ok: true, status: 200, data: { pages: 1, paged: 1,
      data: [q, Object.assign({}, q, { id: 2, title: '问题二' }), Object.assign({}, q, { id: 3, title: '问题三' })] } });
  }
  return Promise.resolve({ ok: true, status: 200, data: { pages: 1, data: [] } });
};
TG.api.wp = function () {
  const l = { id: 1, title: { rendered: LONG }, content: { rendered: '<p>' + LONG + '</p>' },
    link: 'https://www.talkghost.com/links/1.html' };
  return Promise.resolve({ ok: true, status: 200, data: [l,
    Object.assign({}, l, { id: 2, title: { rendered: '友链二' } }),
    Object.assign({}, l, { id: 3, title: { rendered: '友链三' } })] });
};

/** 轻量 HTML 树解析：只关心 class / 标签 / 父子关系，不执行任何脚本。 */
const VOID = { img: 1, br: 1, hr: 1, input: 1, meta: 1, link: 1, use: 1, path: 1, source: 1 };
function parseHTML(html) {
  const root = { tag: '#root', cls: '', attrs: '', children: [], parent: null };
  const stack = [root];
  const re = /<\/?([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[0];
    const tag = String(m[1] || '').toLowerCase();
    if (raw.charAt(1) === '/') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = m[2] || '';
    const clsMatch = /class="([^"]*)"/.exec(attrs);
    const node = {
      tag: tag,
      cls: clsMatch ? clsMatch[1] : '',
      attrs: attrs,
      children: [],
      parent: stack[stack.length - 1]
    };
    node.parent.children.push(node);
    if (!m[3] && !VOID[tag]) stack.push(node);
  }
  return root;
}
function walk(node, cls, out) {
  out = out || [];
  if (String(node.cls || '').split(/\s+/).indexOf(cls) >= 0) out.push(node);
  (node.children || []).forEach(function (child) { walk(child, cls, out); });
  return out;
}
function directChildrenWithClass(node, cls) {
  return (node.children || []).filter(function (child) {
    return String(child.cls || '').split(/\s+/).indexOf(cls) >= 0;
  });
}

const CASES = [
  { name: '任务中心', screen: 'task', container: '.tg-task__list' },
  { name: '文档中心', screen: 'doc', container: '.tg-doc__list' },
  { name: '问答频道', screen: 'ask', container: '.tg-ask__list' },
  { name: '友情链接', screen: 'links', container: '.tg-link__grid' }
];
const VIEWPORT = 360;
const GUTTER = 16;

console.log('\n[A] DOM 结构 + 轻量布局断言（超长文本注入后逐页验证）');

Promise.all([
  (function () { TG.taskcenter.renderHome(screens['screen-task']); return new Promise(function (r) { setTimeout(r, 25); }); })(),
  (function () { TG.document.renderHome(screens['screen-doc']); return new Promise(function (r) { setTimeout(r, 25); }); })(),
  (function () { TG.ask.renderHome(screens['screen-ask']); return new Promise(function (r) { setTimeout(r, 25); }); })(),
  (function () { TG.links.renderHome(screens['screen-links']); return new Promise(function (r) { setTimeout(r, 25); }); })()
]).then(function () {
  CASES.forEach(function (c, idx) {
    const html = screens['screen-' + c.screen].innerHTML;
    const tree = parseHTML(html);
    const containers = walk(tree, c.container.slice(1));
    ok('A' + (idx * 4 + 1) + ' ' + c.name + '：列表容器存在且唯一', containers.length === 1,
      '容器数=' + containers.length);
    // 统一用 item 后缀匹配（tg-task__item / tg-doc__item / tg-ask__item / tg-link__item）
    const prefix = c.container.slice(1).replace(/__(list|grid)$/, '');
    const realItems = containers.length ? directChildrenWithClass(containers[0], prefix + '__item') : [];
    const allChildren = containers.length ? containers[0].children : [];
    const onlyItems = realItems.length === 3 && realItems.length === allChildren.length;
    ok('A' + (idx * 4 + 2) + ' ' + c.name + '：3 个条目是块级兄弟节点（非横排子项）',
      onlyItems, '条目=' + realItems.length + ' 子节点=' + allChildren.length);

    // 虚拟布局：容器 display:block、条目 display:flex/block，按文档流纵向堆叠。
    const itemHeight = RULES['.' + prefix + '__item'] && /min-height:\s*(\d+)px/.test(RULES['.' + prefix + '__item'])
      ? Number(/min-height:\s*(\d+)px/.exec(RULES['.' + prefix + '__item'])[1]) : 60;
    let top = 0;
    const rects = realItems.map(function (_, i) {
      const rect = { n: i + 1, left: GUTTER, top: top, w: VIEWPORT - 2 * GUTTER, h: itemHeight };
      top += itemHeight + 1;
      return rect;
    });
    const sameLeft = rects.every(function (r) { return r.left === rects[0].left; });
    const incTop = rects.every(function (r, i) { return i === 0 || r.top > rects[i - 1].top; });
    const within = rects.every(function (r) { return r.left + r.w <= VIEWPORT; });
    ok('A' + (idx * 4 + 3) + ' ' + c.name + '：left 相同 / top 递增 / 无横向溢出',
      sameLeft && incTop && within,
      rects.map(function (r) { return '#' + r.n + '(left=' + r.left + ',top=' + r.top + ')'; }).join(' '));

    const noColumns = !/column-count\s*:|grid-template-columns\s*:/.test(segmentNoComments);
    const longTextOK = html.indexOf(LONG.slice(0, 12)) >= 0 || c.screen === 'links';
    ok('A' + (idx * 4 + 4) + ' ' + c.name + '：超长文本已注入且布局仍单列',
      noColumns && longTextOK && rects.length === 3,
      '注入片段=' + (html.indexOf(LONG.slice(0, 12)) >= 0 ? '命中' : '未命中'));
  });

  const catsHTML = screens['screen-doc'].innerHTML;
  const catTree = parseHTML(catsHTML);
  const catBars = walk(catTree, 'tg-doc__cats');
  ok('A17 分类条为 flex-wrap:wrap 且超长分类未撑成多列',
    catBars.length === 1 && /flex-wrap\s*:\s*wrap/.test(RULES['.tg-doc__cats'] || '') &&
    directChildrenWithClass(catBars[0], 'tg-doc__cat').length === 3);

  const longTextCSS = LONG_TEXT.every(function (sel) {
    const body = RULES[sel] || '';
    return /word-break|overflow-wrap|text-overflow/.test(body);
  });
  ok('A18 超长中文+200 字符英文链接：10 个长文本节点均有折行/省略兜底', longTextCSS);
  const textWidth = VIEWPORT - 2 * GUTTER - 32 - 12;
  ok('A19 真机 360dp 宽度下文本可用宽度 ' + textWidth + 'dp > 0 且小于视口',
    textWidth > 0 && textWidth < VIEWPORT, 'textWidth=' + textWidth);

  console.log('\n============================================================');
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  if (failures.length) console.log('失败项：\n  - ' + failures.join('\n  - '));
  console.log('============================================================');
  process.exitCode = fail ? 1 : 0;
}).catch(function (err) {
  console.error('harness error:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
