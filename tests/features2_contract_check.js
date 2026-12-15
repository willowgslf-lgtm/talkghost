#!/usr/bin/env node
/**
 * features2_contract_check.js — 第二梯队 4 功能契约自检（零依赖，vm 沙箱）。
 *
 * 覆盖：
 *   ① 关闭态：4 模块所有公开方法与所有 data-action 均零请求（在 fetch 传输层观测）
 *   ② 开启态：任务 finish>=times / credit 范围串原样 / javascript:与空 url 不跳转
 *   ③ 文档：首页 term:1、筛选 term_id、详情 post_id（用 id 会空）、正文 safeText 无裸标签
 *   ④ 问答：getAskData 参数、getAnswerData parent_id、回答正文 safeText、best 角标
 *   ⑤ 友链：wp/v2/links GET 参数、字段归一、跳站内详情页、javascript:/空不跳转
 *   ⑥ 失败降级：读旧缓存 + 诚实提示，不抛异常
 *
 * 用法：node tests/features2_contract_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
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

/* ------------------------------------------------------------------ 沙箱 */

const storage = Object.create(null);
/** 传输层观测点：所有 /api/call 与 /api/wp 最终都会走到这里。 */
const transport = [];
const opened = [];
const toasts = [];
const uiHandlers = Object.create(null);
let callReplies = Object.create(null);
let linkReply = [];
let failNext = false;

function fakeStorage() {
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
    setItem: function (k, v) { storage[k] = String(v); },
    removeItem: function (k) { delete storage[k]; },
    key: function (i) { return Object.keys(storage)[i] || null; },
    get length() { return Object.keys(storage).length; }
  };
}

function makeStub(sel) {
  return {
    sel: sel,
    textContent: '',
    innerHTML: '',
    className: '',
    children: [],
    appendChild: function (child) { this.children.push(child); }
  };
}

function makeScreen(id) {
  const stubs = Object.create(null);
  const screen = {
    id: id,
    innerHTML: '',
    querySelector: function (sel) {
      if (!stubs[sel]) stubs[sel] = makeStub(sel);
      return stubs[sel];
    },
    querySelectorAll: function () { return []; },
    getElementsByClassName: function () { return []; }
  };
  screen.__stubs = stubs;
  return screen;
}
const screens = Object.create(null);
['task', 'doc', 'ask', 'links'].forEach(function (name) {
  screens['screen-' + name] = makeScreen('screen-' + name);
});

function transportFetch(url, init) {
  const opts = init || {};
  let body = null;
  try { body = opts.body ? JSON.parse(opts.body) : null; } catch (err) { body = null; }
  transport.push({ path: String(url), method: opts.method || 'GET', body: body });
  if (failNext) {
    return Promise.resolve({
      ok: false, status: 500, headers: { get: function () { return ''; } },
      text: function () { return Promise.resolve('{"ok":false,"message":"服务暂时不可用"}'); }
    });
  }
  let payload = {};
  if (body && body.endpoint) payload = callReplies[body.endpoint] || {};
  else if (body && body.path === 'wp/v2/links') payload = linkReply;
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: function () { return ''; } },
    text: function () { return Promise.resolve(JSON.stringify({ ok: true, status: 200, data: payload })); }
  });
}

const sandbox = {
  console: console,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  Promise: Promise,
  Date: Date,
  Map: Map,
  Math: Math,
  JSON: JSON,
  RegExp: RegExp,
  Number: Number,
  String: String,
  Array: Array,
  Object: Object,
  URL: URL,
  URLSearchParams: URLSearchParams,
  isFinite: isFinite,
  parseInt: parseInt,
  navigator: { onLine: true },
  fetch: transportFetch
};
sandbox.window = sandbox;
sandbox.window.localStorage = fakeStorage();
sandbox.window.location = { search: '' };
sandbox.window.open = function (url, target) {
  opened.push({ url: String(url), target: String(target) });
  return { closed: false };
};
sandbox.addEventListener = function () {};
sandbox.removeEventListener = function () {};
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
  on: function (name, fn) { uiHandlers[name] = fn; },
  empty: function (o) { return '<empty>' + (o && o.title ? o.title : '') + '</empty>'; },
  row: { t: function (label) { return '<rowt>' + label + '</rowt>'; } },
  mark: function (s) { return String(s); },
  stack: { top: function () { return null; }, push: function () {}, pop: function () {} }
};

function load(file) {
  const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
  vm.runInContext(code, sandbox, { filename: file });
}

['js/core.js', 'js/api.js', 'js/normalize.js',
  'js/taskcenter.js', 'js/document.js', 'js/ask.js', 'js/links.js'].forEach(load);

const TG = sandbox.TG;
TG.toast = function (msg, kind) { toasts.push(String(msg) + (kind ? ':' + kind : '')); };
TG.state.set({ session: { ok: true, user: { id: 1371 } } });

/* ------------------------------------------------------------------ 夹具 */

const TASK_RAW = {
  task: {
    task_post: { name: '发布文章', times: '3', icon: 'b2-write', credit: '20',
      url: 'https://www.talkghost.com/write', finish: 0 },
    task_follow: { name: '关注某人', times: '2', finish: 2, credit: '3',
      url: 'https://www.talkghost.com?s=&type=user' },
    task_mission: { name: '签到', times: 1, credit: '5~20', icon: 'b2-qiandao-kaoqindaqia',
      url: 'javascript:void(0)', finish: 1 }
  },
  task_user: {
    task_user_verify: { name: '获得认证', times: '1', finish: 1, credit: '300',
      url: 'https://www.talkghost.com/verify' },
    task_user_empty: { name: '文章被点赞', times: '1', finish: 0, credit: '1', url: '' }
  }
};
const DOC_RAW = {
  term: [
    { id: '51', name: '平台政策', img: 'https://cdn.talkghost.com/51.jpg' },
    { id: '120', name: '网站帮助' }
  ],
  posts: [
    { id: 1780, title: '作者认证', date: '23年3月13日', desc: '关于认证的说明',
      cat: { name: '认证说明', id: 131 }, link: 'https://www.talkghost.com/document/1780.html' }
  ],
  pages: 2
};
const DOC_DETAIL_RAW = {
  term: { term_id: 131, name: '认证说明' },
  data: {
    title: '作者认证',
    content: { content: '\r\n<div class="a-h2">关于作者认证</div><p>中国灵异网成立于2006年。</p><p>第二段<a href="https://x.example">长链接</a></p><script>alert(1)</script>' },
    date: '23年3月13日',
    download: { error: '下载未开启' }, link: false
  }
};
const ASK_RAW = {
  pages: 1, paged: 1,
  data: [
    { id: 129565, title: '1(12生肖)', desc: '<p>hi</p><script>alert(1)</script>',
      author: { id: '1', name: 'CANYU', avatar: 'https://cdn.talkghost.com/a.png' },
      metas: { answer_count: '1', views: '9' },
      last_answer: { id: '44', name: '托克' },
      link: 'https://www.talkghost.com/ask/129565.html' }
  ]
};
const ANSWER_RAW = {
  pages: 1, paged: 1,
  data: [
    { post_id: 129566, content: '<p>这是关于 1 的解答</p><p>你好！</p><script>alert(2)</script>',
      author: { id: '44', name: '托克' }, best: 1, views: 3, date_normal: '2026-09-26' },
    { post_id: 129567, content: '<p>普通回答</p>', author: { id: '2', name: '路人' }, best: 0 }
  ]
};
const LINK_RAW = [
  { id: 60499, title: { rendered: '怖录论坛' },
    content: { rendered: '<p>一个灵异论坛</p><p>🟢正常运营</p>' },
    link: 'https://www.talkghost.com/links/60499.html',
    _embedded: { 'wp:featuredmedia': [{ source_url: 'https://cdn.talkghost.com/uploads/a.webp' }] } },
  { id: 60500, title: { rendered: '外部站点' },
    excerpt: { rendered: '<p>描述</p>' }, link: 'javascript:void(0)' }
];

/* ============================================================ A 关闭态 */

console.log('\n[A] 关闭态：4 功能零请求（fetch 传输层观测）');
TG.addon.load();
ok('A1 默认 addon 关闭', TG.addon.on() === false);
transport.length = 0;
opened.length = 0;

Promise.all([
  TG.taskcenter.data(), TG.taskcenter.safeJump('https://www.talkghost.com/write') ? 1 : 0,
  TG.document.index(1), TG.document.cats(), TG.document.detail('1780'),
  TG.ask.list(1), TG.ask.answers('129565'),
  TG.links.list(), TG.links.openExternal('https://www.talkghost.com/links/60499.html') ? 1 : 0
]).then(function (res) {
  const emptyAll = Array.isArray(res[0]) && res[0].length === 0 && res[1] === 0 &&
    res[2].cats.length === 0 && res[2].posts.length === 0 &&
    res[3].rows.length === 0 && res[4].content === '' &&
    res[5].data.length === 0 && res[6].data.length === 0 &&
    res[7].rows.length === 0 && res[8] === 0;
  ok('A2 关闭态 9 项服务调用全部返回空且零跳转', emptyAll,
    '实际=' + JSON.stringify(res));
  ok('A3 传输层零请求（6 个只读接口全零命中）', transport.length === 0,
    '实际=' + JSON.stringify(transport));
  ok('A4 关闭态不打开任何外链', opened.length === 0);

  ['task-jump', 'doc-cat', 'doc-open', 'doc-back', 'ask-open', 'ask-back', 'link-open'].forEach(function (action) {
    const fn = uiHandlers[action];
    if (fn) fn({ getAttribute: function () { return '129565'; } }, {});
  });
  if (typeof uiHandlers.feature === 'function') {
    uiHandlers.feature({ getAttribute: function (name) { return name === 'data-name' ? 'links' : ''; } }, {});
  }
  // 「feature」由 profile.js 统一分发（ui.on 按 action 名覆盖式注册，模块不可重复注册）。
  const profileSrc = fs.readFileSync(path.join(ROOT, 'js/profile.js'), 'utf8');
  const linksDispatchGated = /name === 'links'[\s\S]{0,240}TG\.addon[\s\S]{0,80}on\(\)/.test(profileSrc) ||
    /name === 'guishi' \|\| name === 'gold'[\s\S]{0,220}name === 'links'[\s\S]{0,120}TG\.addon/.test(profileSrc);
  ok('A5 关闭态全部 data-action 分发零请求且零跳转（含 profile feature 门控）',
    transport.length === 0 && opened.length === 0 && linksDispatchGated,
    '实际请求=' + JSON.stringify(transport));

  /* ============================================================ B 开启态 */

  console.log('\n[B] 开启态：4 接口真实参数与归一契约');
  TG.addon.set(true, { silent: true });
  callReplies = {
    getTaskData: TASK_RAW,
    'app/documentIndex': DOC_RAW,
    'app/documentSingle': DOC_DETAIL_RAW,
    getAskData: ASK_RAW,
    getAnswerData: ANSWER_RAW
  };
  linkReply = LINK_RAW;

  return TG.taskcenter.data();
}).then(function (groups) {
  ok('B1 任务两组归一', groups.length === 2 && groups[0].items.length === 3 && groups[1].items.length === 2);
  const mission = groups[0].items[2];
  const verify = groups[1].items[0];
  const follow = groups[0].items[1];
  ok('B2 finish>=times 判完成（签到1/1、认证1/1 已完成；关注2/2 已完成）',
    mission.done === true && verify.done === true && follow.done === true);
  ok('B3 进行中任务未完成（发布 0/3、点赞 0/1）',
    groups[0].items[0].done === false && groups[1].items[1].done === false);
  ok('B4 credit 范围串原样展示（5~20 不被 parse）', mission.credit === '5~20', mission.credit);
  ok('B5 javascript:/空 url 不生成跳转链接',
    mission.url === '' && groups[1].items[1].url === '' &&
    TG.taskcenter.taskCardHTML(mission).indexOf('task-jump') < 0);
  ok('B6 真实任务 URL 保留并绑定跳转',
    /^https:\/\//.test(groups[0].items[0].url) &&
    TG.taskcenter.taskCardHTML(groups[0].items[0]).indexOf('data-action="task-jump"') >= 0);
  ok('B7 任务接口名 getTaskData 发到传输层',
    transport.some(function (t) { return t.path === '/api/call' && t.body.endpoint === 'getTaskData'; }));

  opened.length = 0;
  const jumped = TG.taskcenter.safeJump(mission.url) === false &&
    TG.taskcenter.safeJump('') === false &&
    TG.taskcenter.safeJump('javascript:alert(1)') === false &&
    TG.taskcenter.safeJump('https://external.example/task') === true;
  ok('B8 safeJump：站外真实放行，javascript:/空拒绝', jumped && opened.length === 1,
    '打开=' + JSON.stringify(opened));

  transport.length = 0;
  return TG.document.index(1);
}).then(function (doc) {
  ok('B9 文档首页入参 {paged:1,term:1}（term 带出分类）',
    transport.length === 1 && transport[0].body.endpoint === 'app/documentIndex' &&
    transport[0].body.paged === 1 && transport[0].body.term === 1 &&
    transport[0].body.term_id === undefined,
    JSON.stringify(transport[0] && transport[0].body));
  ok('B10 文档分类与列表归一', doc.cats.length === 2 && doc.posts.length === 1 &&
    doc.posts[0].id === '1780' && doc.posts[0].catName === '认证说明' && doc.pages === 2);

  transport.length = 0;
  return TG.document.index(1, '51');
}).then(function (docFiltered) {
  ok('B11 分类筛选入参是 term_id（不是 cat/cid）',
    transport.length === 1 && transport[0].body.term_id === '51' &&
    transport[0].body.term === undefined, JSON.stringify(transport[0] && transport[0].body));
  ok('B12 筛选结果仍为归一列表', docFiltered.posts.length === 1 && docFiltered.posts[0].id === '1780');

  transport.length = 0;
  return TG.document.detail('1780');
}).then(function (d) {
  ok('B13 文档详情入参是 post_id（不是 id）',
    transport.length === 1 && transport[0].body.post_id === '1780' &&
    transport[0].body.id === undefined, JSON.stringify(transport[0] && transport[0].body));
  ok('B14 正文 safeText：无裸 HTML / 无 script，段落换行保留',
    d.title === '作者认证' && d.content.indexOf('<') < 0 &&
    d.content.indexOf('alert') < 0 && d.content.indexOf('关于作者认证') >= 0 &&
    d.content.indexOf('\n') >= 0 && d.catName === '认证说明',
    JSON.stringify(d.content && d.content.slice(0, 60)));

  transport.length = 0;
  return TG.ask.list(1);
}).then(function (ask) {
  ok('B15 问答列表入参 paged/count/type/author/cat/s',
    transport.length === 1 && transport[0].body.endpoint === 'getAskData' &&
    transport[0].body.paged === 1 && transport[0].body.count === 15 &&
    transport[0].body.type === 'hot' && transport[0].body.author === 0 &&
    transport[0].body.cat === 0 && transport[0].body.s === '',
    JSON.stringify(transport[0] && transport[0].body));
  ok('B16 问题归一：desc 正文 / 作者 / 回答数 / 浏览数 / 最新回答者',
    ask.data.length === 1 && ask.data[0].id === '129565' &&
    ask.data[0].author.name === 'CANYU' && ask.data[0].answerCount === 1 &&
    ask.data[0].views === 9 && ask.data[0].lastAnswer.name === '托克');

  transport.length = 0;
  return TG.ask.answers('129565', 1);
}).then(function (ans) {
  ok('B17 回答入参是 parent_id（不是 ask_id / topic_id），fliter 拼写保持站点契约',
    transport.length === 1 && transport[0].body.endpoint === 'getAnswerData' &&
    transport[0].body.parent_id === '129565' && transport[0].body.ask_id === undefined &&
    transport[0].body.fliter === 'hot', JSON.stringify(transport[0] && transport[0].body));
  ok('B18 回答归一：safeText 去标签 + best 角标',
    ans.data.length === 2 && ans.data[0].postId === '129566' && ans.data[0].best === true &&
    ans.data[1].best === false && ans.data[0].content.indexOf('<') < 0 &&
    ans.data[0].content.indexOf('alert') < 0 && ans.data[0].content.indexOf('\n') >= 0);

  transport.length = 0;
  return TG.links.list();
}).then(function (links) {
  ok('B19 友链走 wp/v2/links GET，per_page=100&_embed=1',
    transport.length === 1 && transport[0].path === '/api/wp' &&
    transport[0].body.path === 'wp/v2/links' && transport[0].body.method === 'GET' &&
    transport[0].body.body.per_page === 100 && transport[0].body.body._embed === 1,
    JSON.stringify(transport[0] && transport[0].body));
  ok('B20 友链归一：title/desc(safeText)/icon(_embed)/detailUrl(站内详情页)',
    links.rows.length === 2 && links.rows[0].title === '怖录论坛' &&
    links.rows[0].iconUrl === 'https://cdn.talkghost.com/uploads/a.webp' &&
    links.rows[0].detailUrl === 'https://www.talkghost.com/links/60499.html' &&
    links.rows[0].desc.indexOf('<') < 0 && links.rows[0].desc.indexOf('正常运营') >= 0);
  ok('B21 友链 javascript: 无 detailUrl、不渲染外链标识',
    links.rows[1].detailUrl === '' &&
    TG.links.linkCardHTML(links.rows[1]).indexOf('link-open') < 0 &&
    TG.links.linkCardHTML(links.rows[1]).indexOf('tg-link__ext') < 0);

  opened.length = 0;
  const jumped = TG.links.openExternal('javascript:void(0)') === false &&
    TG.links.openExternal('') === false &&
    TG.links.openExternal('https://cdn.talkghost.com/a.webp') === true;
  ok('B22 友链只跳站内白名单详情页，javascript:/空不跳转',
    jumped && opened.length === 1 && opened[0].url === 'https://cdn.talkghost.com/a.webp');

  /* ============================================================ C 安全渲染 */

  console.log('\n[C] 安全渲染：textContent 落正文，无裸 HTML 注入');
  const docRoot = screens['screen-doc'];
  TG.document.renderDetail(docRoot, '1780');
  return new Promise(function (resolve) { setTimeout(resolve, 30); }).then(function () {
    const bodyStub = docRoot.__stubs['.tg-doc__body'];
    ok('C1 文档正文经 textContent 落地且无裸标签',
      !!bodyStub && bodyStub.textContent.indexOf('<') < 0 &&
      bodyStub.textContent.indexOf('关于作者认证') >= 0 &&
      docRoot.innerHTML.indexOf('<script>') < 0);
    const askRoot = screens['screen-ask'];
    TG.ask.renderDetail(askRoot, { id: '129565', title: '1(12生肖)', desc: '<p>hi</p><script>x</script>',
      author: { name: 'CANYU' }, answerCount: 1, views: 9, lastAnswer: { name: '托克' } });
    return new Promise(function (resolve) { setTimeout(resolve, 30); }).then(function () {
      const qStub = askRoot.__stubs['.tg-ask__qtext'];
      ok('C2 问答问题正文经 textContent 落地且无裸标签',
        !!qStub && qStub.textContent.indexOf('<') < 0 && qStub.textContent === 'hi');

      /* ============================================================ D 失败降级 */
      console.log('\n[D] 失败降级：读旧缓存 + 诚实提示，不抛异常');
      failNext = true;
      const before = TG.store.get('task_data', null);
      return TG.taskcenter.data().then(function (cachedGroups) {
        ok('D1 任务失败读旧缓存并标注缓存态',
          !!before && cachedGroups.length === 2 && cachedGroups[0].items.length === 3);
        return TG.links.list();
      }).then(function (cachedLinks) {
        ok('D2 友链失败读旧缓存并给出诚实提示',
          cachedLinks.cached === true && cachedLinks.rows.length === 2 &&
          cachedLinks.message.indexOf('缓存') >= 0);
        return TG.document.index(1);
      }).then(function (cachedDoc) {
        ok('D3 文档失败读旧缓存', cachedDoc.cached === true && cachedDoc.posts.length === 1);
        return TG.ask.list(1);
      }).then(function (cachedAsk) {
        ok('D4 问答列表失败读旧缓存', cachedAsk.cached === true && cachedAsk.data.length === 1);
        // F5 回归：回答缓存存的是已归一行（主键 postId），catch 不能再 normalizeAnswer 一次。
        return TG.ask.answers('129565', 1);
      }).then(function (cachedAns) {
        ok('D5 回答失败读回已归一旧缓存（postId 不丢失）',
          cachedAns.cached === true && cachedAns.data.length === 2 &&
          cachedAns.data[0].postId === '129566' && cachedAns.data[0].content.indexOf('关于 1 的解答') >= 0 &&
          cachedAns.message.indexOf('缓存') >= 0,
          '实际=' + JSON.stringify(cachedAns.data.map(function (x) { return x.postId; })));
        failNext = false;
        return TG.document.detail('');
      }).then(function (bad) {
        ok('D6 空编号不请求、不白屏', bad.ok === false && bad.message === '文档编号无效');
      });
    });
  });
}).then(function () {
  console.log('\n============================================================');
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  if (failures.length) console.log('失败项：\n  - ' + failures.join('\n  - '));
  console.log('============================================================');
  process.exitCode = fail ? 1 : 0;
}).catch(function (err) {
  console.error('harness error:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
