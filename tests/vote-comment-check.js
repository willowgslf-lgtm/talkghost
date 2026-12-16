#!/usr/bin/env node
/**
 * vote-comment-check.js — 评论点赞（R1）专项回归测试。
 *
 * 覆盖 team-lead 指定的全部分项：
 *   1. commentVote 入参必须是小写 comment_id（大写 = HTTP200 假成功，须锁死）
 *   2. 假成功（comment_up:0）写后回读不一致 → 回滚
 *   3. 回读与预期相反 → 回滚快照
 *   4. 频控 403 invitation_error → 回滚（且不发回读请求）
 *   5. 已赞态 / 赞数从 getTopicCommentList 自带 vote 字段读
 *   6. 门控关闭 → 零按钮、零请求，commentHTML 与改动前逐字节一致
 *   7. pending 期连点只发 1 个写请求
 *   8. 现有文章点赞（TG.social.vote）零回归
 *
 * 用法：node tests/vote-comment-check.js
 */
'use strict';

const H = require('./vote-test-harness');

let failures = 0;
let passed = 0;

function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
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

const CID = 101748;

function rawComment(vote) {
  return {
    comment_ID: CID,
    comment_content: '这条评论值得点赞',
    comment_author: { id: 1371, name: 'willow柳修', avatar: '' },
    __date: '2026-12-15 20:00:00',
    parent: 0,
    vote: vote
  };
}

/** 改动前的 commentHTML（逐字拷贝自 HEAD 版本）在沙箱里的等价副本。 */
function installBaseline(h) {
  h.run([
    'window.__baselineCommentHTML = function (c, isChild) {',
    '  var num = function (v) { var n = TG.util.num(v); return isNaN(n) ? 0 : n; };',
    '  var esc = TG.util.esc;',
    '  var ago = window.__voteTest.ago;',
    '  var authorPresetKey = window.__voteTest.authorPresetKey;',
    '  var ui = TG.ui;',
    '  if (!c) return \'\';',
    '  var name = (c.author && c.author.name) ? c.author.name : \'匿名\';',
    '  var time = ago(c.time);',
    '  var cls = \'tg-comment\' + (isChild ? \' tg-comment--child\' : \'\');',
    '  var cid = num(c.id);',
    '  var dataId = cid > 0 ? \' data-comment-id="\' + esc(cid) + \'"\' : \'\';',
    '  var style = isChild ? \' style="margin-left: var(--sp-5)"\' : \'\';',
    '  var text = c.content ? esc(c.content) : \'（这条评论没有文字内容）\';',
    '  var authorKey = authorPresetKey(c.author || { name: name });',
    '  return \'<div class="\' + cls + \'"\' + dataId + style + \'>\' +',
    '    \'<button class="tg-comment__avatar" type="button" data-action="open-author" data-key="\' + esc(authorKey) +',
    '      \'" aria-label="查看 \' + esc(name) + \' 的主页" style="display:inline-flex;padding:0;margin:0;border:0;background:transparent;cursor:pointer;vertical-align:middle">\' +',
    '      ui.avatar(name, (c.author && c.author.avatar) || \'\', \'tg-avatar--32\') + \'</button>\' +',
    '    \'<div class="tg-comment__body">\' +',
    '    \'<div class="tg-comment__meta">\' +',
    '    \'<span>\' + esc(name) + \'</span>\' +',
    '    (time ? \'<span>\' + time + \'</span>\' : \'\') +',
    '    \'</div>\' +',
    '    \'<p class="tg-comment__text">\' + text + \'</p>\' +',
    '    \'</div>\' +',
    '    \'</div>\';',
    '};'
  ].join('\n'));
}

/**
 * @param {{voted?:boolean, readBack?:*, write?:Object, freq?:boolean}} s
 */
function makeResponder(s) {
  const state = Object.assign({ voted: false, readBack: undefined, write: null, freq: false }, s || {});
  return {
    state: state,
    fn: function (payload) {
      const ep = String(payload.endpoint || '');
      if (ep === 'commentVote') {
        if (state.freq) {
          return {
            ok: false, status: 403, reason: 'moderated',
            message: '点的太快啦！', data: { code: 'invitation_error', message: '点的太快啦！' }
          };
        }
        return state.write || { ok: true, status: 200, data: { comment_down: 0, comment_up: 0 } };
      }
      if (ep === 'commentVoteData') {
        const v = state.readBack === undefined ? state.voted : state.readBack;
        return { ok: true, status: 200, data: v };
      }
      if (ep === 'getTopicCommentList') return { ok: true, status: 200, data: { list: [], pages: 0 } };
      if (ep === 'postVote') return { ok: true, status: 200, data: { up: 1, down: 0 } };
      return { ok: true, status: 200, data: null };
    }
  };
}

async function run() {
  console.log('\n=== 评论点赞专项（R1）===');

  await CASE('1. commentVote 入参小写 comment_id（大写参数假成功必须锁死）', async function () {
    const s = makeResponder({ voted: true, readBack: true });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const r = await h.TG.social.voteX.tap('comment', CID);
    eq(r, true, '回读为 true 应判成功');
    const w = h.endpoints('commentVote');
    eq(w.length, 1, 'commentVote 写请求条数');
    eq(w[0].params.comment_id, String(CID), '入参必须是小写 comment_id');
    eq(w[0].params.comment_ID, undefined, '不得出现大写 comment_ID');
    eq(w[0].params.id, undefined, '不得出现 id');
    eq(w[0].params.type, 'up', 'type 必须为 up');
    const rb = h.endpoints('commentVoteData');
    eq(rb.length, 1, '成功路径回读一次');
    eq(rb[0].params.comment_id, String(CID), '回读同样用小写 comment_id');
  });

  await CASE('2. 假成功 comment_up:0 + 回读 false → 回滚（绝不显示假已赞）', async function () {
    const s = makeResponder({ voted: false, readBack: false });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const vx = h.TG.social.voteX;
    vx.seed('comment', CID, 3, false);
    const r = await vx.tap('comment', CID);
    eq(r, false, '假成功必须判失败');
    const after = vx.peek('comment', CID);
    eq(after.isset_up, false, '回滚后未赞');
    eq(after.up, 3, '回滚后赞数复原');
    eq(after.pending, false, '回滚后清除 pending');
    const rollbacks = h.busHandlers['tg:voteX'].length > 0 ? h.toasts.length : 0;
    ok(rollbacks > 0, '回滚应给出轻提示');
  });

  await CASE('3. 回读与预期不一致（已赞取消未落库）→ 回滚到点击前快照', async function () {
    const s = makeResponder({ readBack: true });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const vx = h.TG.social.voteX;
    vx.seed('comment', CID, 7, true);
    const r = await vx.tap('comment', CID);
    eq(r, false, '取消未落库应判失败');
    const after = vx.peek('comment', CID);
    eq(after.isset_up, true, '回滚后仍为已赞快照');
    eq(after.up, 7, '回滚后赞数 7');
  });

  await CASE('4. 频控 403 invitation_error → 回滚且不发回读请求', async function () {
    const s = makeResponder({ freq: true });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const r = await h.TG.social.voteX.tap('comment', CID);
    eq(r, false, '频控应判失败');
    eq(h.endpoints('commentVote').length, 1, '只发一次写请求');
    eq(h.endpoints('commentVoteData').length, 0, '频控失败不做回读（避免叠加频控）');
    const after = h.TG.social.voteX.peek('comment', CID);
    eq(after.isset_up, false, '回滚到未赞');
    eq(after.pending, false, '清除 pending');
  });

  await CASE('5. 已赞态 / 赞数从列表 vote.picked / vote.up 读', async function () {
    const s = makeResponder();
    const h = H.createHarness({ addon: true, responder: s.fn });
    const t = h.t();
    const c = t.normalizeComment(rawComment({ up: 12, down: 0, picked: true }));
    eq(c.vote.up, 12, 'normalizeComment 保留 vote.up');
    eq(c.vote.picked, true, 'normalizeComment 保留 vote.picked');
    const html = t.commentHTML(c, false);
    ok(/class="tg-cmtvote is-on"/.test(html), '已赞按钮应带 is-on：' + html);
    ok(/<span class="tg-cmtvote__count">12<\/span>/.test(html), '应显示列表真实赞数 12');
    ok(/data-action="cmt-vote" data-cid="101748"/.test(html), '按钮带 cmt-vote / data-cid');
    ok(/class="tg-cmtvote__icon"/.test(html), '独立图标类名存在');
    eq(h.endpoints('commentVoteData').length, 0, '列表态渲染零额外查态请求');
  });

  await CASE('6a. 门控关闭 → 零按钮零请求，commentHTML 逐字节等同改动前', async function () {
    const s = makeResponder();
    const h = H.createHarness({ addon: false, responder: s.fn });
    installBaseline(h);
    const t = h.t();
    const raw = rawComment({ up: 12, down: 0, picked: true });
    const c = t.normalizeComment(raw);
    const actualTop = t.commentHTML(c, false);
    const actualChild = t.commentHTML(c, true);
    const expectedTop = h.run('window.__baselineCommentHTML').call(null, c, false);
    const expectedChild = h.run('window.__baselineCommentHTML').call(null, c, true);
    eq(actualTop, expectedTop, '一级评论关闭态逐字节一致');
    eq(actualChild, expectedChild, '二级评论关闭态逐字节一致');
    ok((actualTop.match(/class="tg-comment"/g) || []).length === 1, 'class="tg-comment" 精确计数 1');
    ok(/data-comment-id="101748"/.test(actualTop), 'data-comment-id 原样保留');
    ok(actualTop.indexOf('tg-cmtvote') < 0, '关闭态不得出现点赞按钮');
    eq(h.endpoints('commentVoteData').length, 0, '关闭态零回读请求');
    eq(h.endpoints('commentVote').length, 0, '关闭态零写请求');
    const r = await h.TG.social.voteX.tap('comment', CID);
    eq(r, false, '门控关闭 tap 直接返回 false');
    eq(h.endpoints('commentVote').length, 0, '门控关闭 tap 零请求');
  });

  await CASE('6b. 事件委托 cmt-vote 门控关闭不下发请求', async function () {
    const s = makeResponder();
    const h = H.createHarness({ addon: false, responder: s.fn });
    h.TG.circle.bind();
    h.fire('cmt-vote', { 'data-cid': String(CID) });
    await h.settle(10);
    eq(h.endpoints('commentVote').length, 0, '关闭态事件零请求');
  });

  await CASE('7. pending 期连点只发 1 个写请求', async function () {
    const s = makeResponder({ voted: false, readBack: false });
    const h = H.createHarness({ addon: true, responder: s.fn });
    const vx = h.TG.social.voteX;
    vx.save('comment', CID, { up: 4, isset_up: false, at: h.now(), pending: true });
    const r = await vx.tap('comment', CID);
    eq(r, false, 'pending 期点击应被忽略');
    eq(h.endpoints('commentVote').length, 0, 'pending 期零写请求');
    // 解除 pending 后，两次点击之间处于 1200ms 节流窗口，同样只应发出 1 次
    vx.save('comment', CID, { up: 4, isset_up: false, at: h.now(), pending: false });
    h.TG.circle.bind();
    h.fire('cmt-vote', { 'data-cid': String(CID) });
    h.fire('cmt-vote', { 'data-cid': String(CID) });
    await h.settle();
    eq(h.endpoints('commentVote').length, 1, '连点 + 全局节流后写请求恰好 1 次');
  });

  await CASE('8. 文章点赞零回归（现有 TG.social.vote 一行未动）', async function () {
    const s = makeResponder();
    const h = H.createHarness({ addon: false, responder: s.fn });
    const r = await h.TG.social.vote.tap('98765');
    eq(r, true, '文章点赞照常成功');
    const w = h.endpoints('postVote');
    eq(w.length, 1, 'postVote 写请求 1 次');
    eq(w[0].params.post_id, '98765', '现有 post_id 入参不变');
    eq(w[0].params.type, 'up', '现有 type 入参不变');
    eq(h.endpoints('commentVote').length, 0, '文章点赞不触发评论写端点');
    ok(typeof h.TG.social.voteX.tap === 'function', 'voteX 已导出且未覆盖 vote');
  });

  console.log('\n=== 评论点赞专项结果：PASS=' + passed + '  FAIL=' + failures + ' ===');
  if (failures > 0) process.exitCode = 1;
}

run().catch(function (err) {
  console.error('harness 异常：' + (err && err.stack || err));
  process.exitCode = 1;
});
