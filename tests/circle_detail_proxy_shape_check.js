/**
 * 回归：getDataByTopicId 经过代理归一 + api.js 二次归一后，
 * circle.js 的 pickDetail 必须拿到完整话题对象（含 topic_id/title/content）。
 *
 * 背景（2026-12-15 实测站点响应）：站点详情体本身是完整话题对象，但内部还有业务字段
 * `data:{type:'say',data:[]}`。代理通用解包会把它当接口载荷 → 前端拿到空壳 →
 * pickDetail 返回 null → 详情层显示「动态详情暂时加载不出来」。
 * Router.kt / server.py 现对该接口把完整话题再包一层 data（形状由
 * tests/circle_detail_normalization_check.py 断言），本用例验证前端两次解包后的结果。
 *
 * 运行：node tests/circle_detail_proxy_shape_check.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'getDataByTopicId_131687.json'), 'utf8'));

/** 代理（Router.kt / server.py）现在给 getDataByTopicId 的响应形状。 */
const proxyEnvelope = { ok: true, status: 200, data: { data: real } };

function frontendEnvelope() {
  const sandbox = {
    window: {},
    Date,
    Promise,
    setTimeout,
    clearTimeout,
    console,
    fetch: function () {
      return Promise.resolve({
        ok: true,
        status: 200,
        text: function () { return Promise.resolve(JSON.stringify(proxyEnvelope)); }
      });
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8'), sandbox);
  return sandbox.window.TG.api.call('getDataByTopicId', { topic_id: 131687 });
}

/** 与 circle.js pickDetail 同构的提取逻辑（只取详情对象的形状，不依赖 DOM）。 */
function pickDetail(res) {
  if (!res || !res.ok) return null;
  let d = res.data;
  if (Array.isArray(d)) d = d.length ? d[0] : null;
  if (d && typeof d === 'object' && !Array.isArray(d) &&
      d.topic_id === undefined && d.data && typeof d.data === 'object') {
    d = Array.isArray(d.data) ? (d.data.length ? d.data[0] : null) : d.data;
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  return d;
}

frontendEnvelope().then(function (env) {
  assert.strictEqual(env.ok, true, '前端必须收到 ok=true 的详情信封');
  const detail = pickDetail(env);
  assert(detail, 'pickDetail 不得再拿到 null');
  assert.strictEqual(String(detail.topic_id), '131687');
  assert(detail.title && detail.title.length > 0, '标题必须来自真实详情');
  assert(detail.content && detail.content.length > 0, '正文必须来自真实详情');
  assert(detail.author && detail.author.name, '作者必须来自真实详情');
  assert(detail.meta && detail.meta.comment, '评论数等业务字段必须保留');
  console.log('RESULT: PASS — proxy 双解包后 pickDetail 拿到完整话题：',
    JSON.stringify({ topic_id: detail.topic_id, title: detail.title, status: detail.status }));
}).catch(function (e) {
  console.error('FAIL:', e && e.message ? e.message : e);
  process.exitCode = 1;
});
