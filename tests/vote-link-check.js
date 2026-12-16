#!/usr/bin/env node
/**
 * vote-link-check.js — 链接点赞（R2）专项回归测试。
 *
 * 覆盖：
 *   1. linkVote 入参小写 link_id；写返回 1 / -1 toggle；getLinkVote 真实赞数
 *   2. getLinkVote 并发上限 ≤5（12 条友链）
 *   3. 失败 / 返回与预期不符 → 回滚
 *   4. 门控关闭 → 零按钮零请求，linkCardHTML 逐字节等同改动前
 *   5. link-vote 点击不误触 link-open
 *   6. 查态失败 → 无死按钮
 *   7. 10 分钟缓存复用：二次 list() 零额外查态请求
 *
 * 用法：node tests/vote-link-check.js
 */
'use strict';

const H = require('./vote-test-harness');

let failures = 0;
let passed = 0;

function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
  if (actual === expected) return;
  failures += 1;
  throw new Error(msg + '\n      expected=' + JSON.stringify(expected) + '  actual=' + JSON.stringify(actual));
}
async function CASE(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  PASS  ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL  ' + name + '\n        ' + err.message);
  }
}

const LINKS = [];
for (let i = 0; i < 12; i += 1) {
  LINKS.push({
    id: 60499 + i,
    title: { rendered: '友链站点 ' + (i + 1) },
    content: { rendered: '灵异故事与都市传说分享站 ' + (i + 1) },
    link: 'https://www.talkghost.com/links/' + (60499 + i) + '.html'
  });
}

/** 改动前的 linkCardHTML（逐字拷贝自 HEAD 版本）在沙箱里的等价副本。 */
function installBaseline(h) {
  h.run([
    'window.__baselineLinkCardHTML = function (link) {',
    '  var l = link || {};',
    '  var esc = TG.util.esc;',
    '  var thumb = l.iconUrl',
    '    ? \'<img class="tg-link__thumb" src="\' + esc(l.iconUrl) + \'" alt="" loading="lazy">\'',
    '    : \'\';',
    '  var jumpable = !!l.detailUrl;',
    '  var attrs = jumpable',
    '    ? \' data-action="link-open" data-url="\' + esc(l.detailUrl) + \'" role="link" tabindex="0"\'',
    '    : \'\';',
    '  return \'<div class="tg-link__item"\' + attrs + \'>\' +',
    '    thumb +',
    '    \'<div class="tg-link__main">\' +',
    '      \'<span class="tg-link__name">\' + esc(l.title) + \'</span>\' +',
    '      (l.desc ? \'<span class="tg-link__desc">\' + esc(l.desc) + \'</span>\' : \'\') +',
    '    \'</div>\' +',
    '    (jumpable ? \'<span class="tg-link__ext">↗</span>\' : \'\') +',
    '    \'</div>\';',
    '};'
  ].join('\n'));
}

/**
 * @param {{count?:number, writeMode?:string, queryFail?:boolean, delay?:number,
 *   votes?:Object}} o
 */
function makeState(o) {
  const s = Object.assign({
    count: LINKS.length,
    writeMode: 'ok',
    queryFail: false,
    delay: 0,
    votes: {},
    inflight: 0,
    maxInflight: 0
  }, o || {});
  s.fn = function (payload) {
    const ep = String(payload.endpoint || '');
    const path = String(payload.path || '');
    if (path === 'wp/v2/links') {
      return { ok: true, status: 200, data: LINKS.slice(0, s.count) };
    }
    if (ep === 'getLinkVote') {
      const lid = String(payload.link_id || '');
      if (s.queryFail) return { ok: false, status: 500, message: '查态失败' };
      const rec = s.votes[lid] || { isup: false, count: 0 };
      const body = { ok: true, status: 200, data: { isup: rec.isup, count: rec.count } };
      if (s.delay > 0) {
        s.inflight += 1;
        if (s.inflight > s.maxInflight) s.maxInflight = s.inflight;
        return new Promise(function (resolve) {
          setImmediate(function () {
            setImmediate(function () { s.inflight -= 1; resolve(body); });
          });
        });
      }
      return body;
    }
    if (ep === 'linkVote') {
      const lid = String(payload.link_id || '');
      if (s.writeMode === 'zero') return { ok: true, status: 200, data: 0 };
      if (s.writeMode === 'fail') {
        return { ok: false, status: 403, message: '操作失败',
          data: { code: 'invitation_error', message: '点的太快啦！' } };
      }
      if (s.writeMode === 'wrong') return { ok: true, status: 200, data: 1 };
      const rec = s.votes[lid] || { isup: false, count: 0 };
      rec.isup = !rec.isup;
      rec.count = Math.max(0, rec.count + (rec.isup ? 1 : -1));
      s.votes[lid] = rec;
      return { ok: true, status: 200, data: rec.isup ? 1 : -1 };
    }
    return { ok: true, status: 200, data: null };
  };
  return s;
}

async function run() {
  console.log('\n=== 链接点赞专项（R2）===');

  await CASE('1. link_id 小写入参 + 写返回 1/-1 toggle + getLinkVote 真实赞数', async function () {
    const s = makeState({ count: 1, votes: { '60499': { isup: false, count: 5 } } });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const res = await h.TG.links.list();
    eq(res.ok, true, '友链列表加载成功');
    eq(res.rows[0].count, 5, '真实赞数 5 回填');
    eq(res.rows[0].isup, false, '未赞态回填');
    const q = h.endpoints('getLinkVote');
    eq(q.length, 1, 'getLinkVote 调用 1 次');
    eq(q[0].params.link_id, '60499', '查态入参必须小写 link_id');
    eq(q[0].params.link_ID, undefined, '不得出现 link_ID');

    const vx = h.TG.social.voteX;
    const first = await vx.tap('link', '60499');
    eq(first, true, '点赞成功');
    eq(s.votes['60499'].isup, true, '站点侧已赞');
    eq(vx.peek('link', '60499').up, 6, '本地赞数 5+1=6');
    const w = h.endpoints('linkVote');
    eq(w.length, 1, 'linkVote 写 1 次');
    eq(w[0].params.link_id, '60499', '写入参必须小写 link_id');
    eq(w[0].params.type, 'up', 'type=up');

    const second = await vx.tap('link', '60499');
    eq(second, true, '取消成功');
    eq(s.votes['60499'].isup, false, '站点侧取消');
    eq(vx.peek('link', '60499').up, 5, '本地赞数回到 5');
    eq(h.endpoints('linkVote')[1].params.link_id, '60499', '第二次仍用小写 link_id');
  });

  await CASE('2. 12 条友链 getLinkVote 并发上限 ≤5', async function () {
    const s = makeState({ count: 12, delay: 1 });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const res = await h.TG.links.list();
    eq(res.rows.length, 12, '12 条友链全部返回');
    eq(h.endpoints('getLinkVote').length, 12, '12 次查态请求');
    ok(s.maxInflight <= 5, '并发上限必须 ≤5，实测 ' + s.maxInflight);
    ok(s.maxInflight === 5, '并发应打满 5（实测 ' + s.maxInflight + '），确认并行而非串行');
  });

  await CASE('3a. 写返回 0（假失败）→ 回滚', async function () {
    const s = makeState({ count: 1, writeMode: 'zero' });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    const vx = h.TG.social.voteX;
    const before = vx.peek('link', '60499');
    const r = await vx.tap('link', '60499');
    eq(r, false, '返回 0 必须判失败');
    const after = vx.peek('link', '60499');
    eq(after.isset_up, before.isset_up, '已赞态回滚');
    eq(after.up, before.up, '赞数回滚');
    eq(after.pending, false, '清除 pending');
  });

  await CASE('3b. 写返回方向与预期不符（+1 重复点赞）→ 回滚', async function () {
    const s = makeState({ count: 1, writeMode: 'wrong', votes: { '60499': { isup: true, count: 3 } } });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    const vx = h.TG.social.voteX;
    vx.seed('link', '60499', 3, true);
    const r = await vx.tap('link', '60499'); // 预期 -1，站点回 +1
    eq(r, false, '方向不符必须判失败');
    const after = vx.peek('link', '60499');
    eq(after.isset_up, true, '回滚为已赞');
    eq(after.up, 3, '回滚赞数 3');
  });

  await CASE('3c. 写 403 → 回滚，不产生假状态', async function () {
    const s = makeState({ count: 1, writeMode: 'fail' });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    const vx = h.TG.social.voteX;
    const r = await vx.tap('link', '60499');
    eq(r, false, '403 判失败');
    const after = vx.peek('link', '60499');
    eq(after.isset_up, false, '回滚未赞');
    eq(after.pending, false, '清除 pending');
  });

  await CASE('4. 门控关闭 → 零按钮零请求，linkCardHTML 逐字节等同改动前', async function () {
    const s = makeState({ count: 1 });
    const h = H.createHarness({ addon: false, responder: s.fn });
    installBaseline(h);
    const t = h.t();
    const l = t.normalizeLink(LINKS[0]);
    const actual = t.linkCardHTML(l);
    const expected = h.run('window.__baselineLinkCardHTML').call(null, l);
    eq(actual, expected, '关闭态 linkCardHTML 逐字节一致');
    ok(actual.indexOf('tg-link__vote') < 0, '关闭态无点赞按钮');
    ok(/data-action="link-open"/.test(actual), 'link-open 跳转属性不变');
    const res = await h.TG.links.list();
    eq(res.rows.length, 0, '关闭态 gated 直接返回空列表');
    eq(h.endpoints('getLinkVote').length, 0, '关闭态零查态请求');
    eq(h.endpoints('wp/v2/links').length, 0, '关闭态零友链列表请求');
    const r = await h.TG.social.voteX.tap('link', '60499');
    eq(r, false, '关闭态 tap 返回 false');
    eq(h.endpoints('linkVote').length, 0, '关闭态零写请求');
  });

  await CASE('5. link-vote 点击不误触 link-open 跳转', async function () {
    const s = makeState({ count: 1 });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    h.TG.links.renderHome(h.els.root);
    await h.settle();
    h.fire('link-vote', { 'data-lid': '60499' });
    await h.settle();
    eq(h.endpoints('linkVote').length, 1, '点赞写请求 1 次');
    eq(h.windowOpens.length, 0, '点赞不得打开站内详情页');
  });

  await CASE('6. 查态失败 → 无死按钮（不渲染点赞入口）', async function () {
    const s = makeState({ count: 1, queryFail: true });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const res = await h.TG.links.list();
    eq(res.ok, true, '查态失败不影响友链列表');
    eq(res.rows.length, 1, '友链仍展示');
    const html = h.t().linkCardHTML(res.rows[0]);
    ok(html.indexOf('link-vote') < 0, '状态未知时不得渲染按钮：' + html);
    ok(html.indexOf('tg-link__name') > 0, '友链名称仍正常渲染');
  });

  await CASE('7. 10 分钟缓存复用：二次 list() 零额外查态请求', async function () {
    const s = makeState({ count: 2, votes: {
      '60499': { isup: true, count: 9 },
      '60500': { isup: false, count: 2 }
    } });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    eq(h.endpoints('getLinkVote').length, 2, '首屏 2 条查态');
    await h.TG.links.list();
    eq(h.endpoints('getLinkVote').length, 2, '缓存窗口内二次加载零额外请求');
    const html = h.t().linkCardHTML({ id: '60499', title: '怖录论坛', isup: true, count: 9 });
    ok(/class="tg-link__vote is-on"/.test(html), '已赞态按钮 is-on');
    ok(/<span class="tg-link__vote-count">9<\/span>/.test(html), '真实赞数 9 上屏');
  });

  await CASE('8. pending 期连点只发 1 个写请求', async function () {
    const s = makeState({ count: 1 });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    const vx = h.TG.social.voteX;
    vx.save('link', '60499', { up: 5, isset_up: false, at: h.now(), pending: true });
    const r = await vx.tap('link', '60499');
    eq(r, false, 'pending 期点击忽略');
    eq(h.endpoints('linkVote').length, 0, 'pending 期零写请求');
  });

  await CASE('9. 写失败令牌不落盘（votes_link 只固化成功终态）', async function () {
    const s = makeState({ count: 1, writeMode: 'zero' });
    const h = H.createHarness({ addon: true, responder: s.fn });
    await h.TG.links.list();
    const vx = h.TG.social.voteX;
    await vx.tap('link', '60499');
    const disk = JSON.parse(h.storage['tg_votes_link'] || '{}');
    ok(!disk['60499'] || disk['60499'].pending !== true, 'pending 态绝不落盘');
  });

  console.log('\n=== 链接点赞专项结果：PASS=' + passed + '  FAIL=' + failures + ' ===');
  if (failures > 0) process.exitCode = 1;
}

run().catch(function (err) {
  console.error('harness 异常：' + (err && err.stack || err));
  process.exitCode = 1;
});
