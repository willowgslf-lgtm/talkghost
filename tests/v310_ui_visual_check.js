#!/usr/bin/env node
/**
 * v310_ui_visual_check.js — T01 / T03 的真实浏览器渲染验收。
 *
 * 用 Edge headless + CDP 加载完整 App，断言底栏 FB 五格的尺寸/配色/图标，
 * 断言发帖页与 ui-v4.html「邮件式」结构同构，并输出暗/亮两张截图。
 *
 * 用法：node tests/v310_ui_visual_check.js
 * 产物：tests/artifacts/v310_compose_{dark,light}.png、v310_ui_report.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const assert = require('assert');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ARTIFACTS = path.join(__dirname, 'artifacts');
const PORT = 18787;
const CDP_PORT = 18788;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function browser() {
  const p = BROWSERS.find((b) => fs.existsSync(b));
  if (!p) throw new Error('未找到 Edge/Chrome');
  return p;
}

function serve() {
  const mime = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.webmanifest': 'application/manifest+json'
  };
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'Content-Type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    });
    s.listen(PORT, '127.0.0.1', () => resolve(s));
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  async evaluate(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }
}

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const server = await serve();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v310-'));
  const child = spawn(browser(), [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', '--hide-scrollbars',
    `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*',
    `--user-data-dir=${profile}`, '--window-size=390,844', 'about:blank'
  ], { stdio: 'ignore' });

  const report = { checks: [], screenshots: [], errors: [] };
  let ws = null;
  try {
    let targets = null;
    for (let i = 0; i < 60; i += 1) {
      try {
        const txt = await new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${CDP_PORT}/json/list`, (res) => {
            let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(b));
          }).on('error', reject);
        });
        targets = JSON.parse(txt);
        if (targets && targets.some((t) => t.type === 'page')) break;
      } catch (_) { /* retry */ }
      await sleep(200);
    }
    assert(targets && targets.some((t) => t.type === 'page'), 'CDP 页面目标未就绪');
    const target = targets.find((t) => t.type === 'page');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const cdp = new CDP(ws);
    cdp.handlers = cdp.handlers || {};
    cdp.handlers['Runtime.exceptionThrown'] = [(p) => {
      report.errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    }];
    cdp.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown' && cdp.handlers['Runtime.exceptionThrown']) {
        cdp.handlers['Runtime.exceptionThrown'].forEach((fn) => fn(m.params));
      }
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }] });
    cdp.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method !== 'Fetch.requestPaused') return;
      const url = m.params.request.url || '';
      let ep = '';
      let wpPath = '';
      let pdObj = {};
      try {
        pdObj = JSON.parse(m.params.request.postData || '{}');
        ep = pdObj.endpoint || '';
        wpPath = pdObj.path || '';
      } catch (_) { /* noop */ }
      const api = url + ' ' + ep + ' ' + wpPath;
      let body = { ok: true, status: 200, data: [] };
      // 站点圈名快照 + 已加入集合（docs/site-circle-taxonomy.md）
      if (api.includes('getAllCircleData')) {
        body = { ok: true, status: 200, data: { tags: [], list: [{ tag_name: '≡灵异周边≡', list: [
          { id: 53, name: '网站事务' }, { id: 54, name: '作者认证' }, { id: 55, name: '预测师管理' },
          { id: 64, name: '民俗文化' }, { id: 91, name: '诡事档案馆' },
          { id: 92, name: '恐怖映相馆' }, { id: 440, name: '灵异求助' },
          { id: 93, name: '解梦' }, { id: 354, name: '闲聊圈' }
        ] }] } };
      }
      // 真实站点附件样本：pdf 文件 + mp4 视频（site_probe 第 8/16 页实测）
      if (api.includes('getTopicList')) {
        body = { ok: true, status: 200, data: [{
          topic_id: 61216, title: '附件验收动态', content: '这条动态带文件和视频附件',
          type: 'say', author: { id: 1, name: '测试作者' }, date: Math.floor(Date.now() / 1000),
          attachment: {
            image: [{ url: 'https://example.com/cover.jpg' }],
            file: [{ id: 28984, link: false, size: '4.78 MB', ext: 'pdf', name: '基督何许人也.pdf' }],
            video: [{ id: 130298, link: 'https://example.com/a.mp4', poster: '', mime_type: 'video/mp4', filesize: 7569031 }]
          }
        }, {
          topic_id: 61217, title: '重复封面动态', content: '封面 URL 与上一条相同，应被去重',
          type: 'say', author: { id: 2, name: '另一作者' }, date: Math.floor(Date.now() / 1000),
          attachment: { image: [{ url: 'https://example.com/cover.jpg' }], file: [], video: [] }
        }] };
      }
      // 圈子评论：第一页 2 条 + 第二页 1 条，验证自动拉完而不是只显示第一页
      if (api.includes('getTopicCommentList')) {
        const cp = Number(pdObj.paged) || 1;
        const mk = (id, text) => ({
          comment_ID: id, comment_content: text,
          comment_author: { name: '评论者' + id }, parent: '0',
          child_comments: { list: [], count: 0, pages: 1 }
        });
        body = {
          ok: true, status: 200,
          data: {
            pages: 2,
            list: cp === 1 ? [mk('901', '圈子评论一'), mk('902', '圈子评论二')] : [mk('903', '圈子评论三')]
          }
        };
      }
      // 故事评论：子回复在 ul.children，旧解析器只查 article 会全丢
      if (api.includes('getCommentList')) {
        const html = '<li><article class="comment" id="comment-911">' +
          '<a class="comment-author" href="/users/a"><span class="comment-author-name">故事作者甲</span></a>' +
          '<div class="comment-content-text">故事主评论</div></article>' +
          '<ul class="children"><li><article class="comment" id="comment-912">' +
          '<a class="comment-author" href="/users/b"><span class="comment-author-name">故事作者乙</span></a>' +
          '<div class="comment-content-text">故事子回复</div></article></li></ul></li>';
        body = { ok: true, status: 200, data: { data: html } };
      }
      // 站点文章分类（wp/v2/categories 实测）
      if (api.includes('wp/v2/categories')) {
        body = { ok: true, status: 200, data: [
          { id: 286, name: '亲身经历' }, { id: 16, name: '民间奇谈' },
          { id: 1, name: '灵异事件' }, { id: 20, name: '未解之谜' }
        ] };
      }
      if (api.includes('getCurrentUserCircleData')) {
        body = { ok: true, status: 200, data: { circles: [{ id: 64 }, { id: 92 }, { id: 93 }] } };
      }
      if (url.includes('/api/status')) body = { ok: false };
      if (url.includes('/api/tts/status')) body = { ok: false, engine: 'none' };
      cdp.send('Fetch.fulfillRequest', {
        requestId: m.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
        body: Buffer.from(JSON.stringify(body)).toString('base64')
      }).catch(() => {});
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html?tab=compose&v=${Date.now()}` });
    await sleep(3200);
    // 清空草稿再重载：保证「默认不选」断言不受上次运行的 localStorage 影响
    await cdp.evaluate(`localStorage.clear(); true`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(2800);
    await cdp.evaluate(`(() => { const s=document.getElementById('splash'); if(s){s.hidden=true;s.classList.remove('is-open');} return true; })()`);
    await sleep(300);

    function check(name, actual, expected) {
      assert.strictEqual(actual, expected, `${name}: expected=${expected} actual=${actual}`);
      report.checks.push({ name, actual });
    }

    // ---- T01 底栏 ----
    const tabs = await cdp.evaluate(`Array.from(document.querySelectorAll('#tabbar .tg-tab')).map(b=>b.getAttribute('data-tab')).join(',')`);
    check('底栏五格顺序', tabs, 'discover,library,circle,compose,me');
    const bar = await cdp.evaluate(`(() => { const e=document.querySelector('#tabbar'), s=getComputedStyle(e), t=document.querySelector('#tabbar [data-tab="compose"]'), i=t.querySelector('.icon'), l=t.querySelector('.tg-tab__label'); return {h:s.height,bg:s.backgroundColor,icon:getComputedStyle(i).width,label:getComputedStyle(l).fontSize,active:getComputedStyle(t).color,isActive:t.classList.contains('is-active')}; })()`);
    check('发帖格高亮', bar.isActive, true);
    check('底栏高度 49px', bar.h, '49px');
    check('图标 26px', bar.icon, '26px');
    check('标签 11px', bar.label, '11px');
    check('发帖选中 FB 蓝', bar.active, 'rgb(24, 119, 242)');

    // ---- T03 发帖页结构 ----
    const compose = await cdp.evaluate(`(() => {
      const s=document.getElementById('screen-compose');
      return {
        active:s.classList.contains('is-active'),
        sheet:!!s.querySelector('.cp-sheet'),
        field:!!s.querySelector('.cp-field .cp-input'),
        rules:s.querySelectorAll('.cp-rule').length,
        body:!!s.querySelector('textarea.cp-body'),
        tools:s.querySelectorAll('.cp-tool').length,
        chips:document.querySelectorAll('#cpChips .cp-chip').length,
        catsTitle:document.querySelector('.cp-cats-t')?.textContent||'',
        publish:document.querySelector('[data-action="compose-publish"]')?.textContent||'',
        title:document.querySelector('.tg-topbar__title')?.textContent||''
      };
    })()`);
    check('发帖页已激活', compose.active, true);
    check('邮件结构两条发丝线', compose.rules, 2);
    check('邮件结构两个工具图标', compose.tools, 2);
    check('顶栏标题', compose.title, '发帖');
    check('顶栏发布按钮', compose.publish, '发布');
    assert(compose.sheet && compose.field && compose.body, '发帖页缺少 .cp-sheet / .cp-input / .cp-body');
    report.checks.push({ name: '邮件式结构', actual: 'ok' });
    // Q8：8 个热门圈排除 53/54 后剩 6 个；站点无默认选中，chip 全不亮
    check('分类 chip 数量（Q8 过滤后）', compose.chips, 6);
    const chipState = await cdp.evaluate(`(() => {
      const cs=Array.from(document.querySelectorAll('#cpChips .cp-chip'));
      return {
        names:cs.map(c=>c.textContent.replace(/未加入/,'').trim()).join(','),
        on:cs.filter(c=>c.classList.contains('on')).length,
        enabled:cs.filter(c=>!c.disabled).map(c=>c.textContent.replace(/未加入/,'').trim()).join(','),
        disabled:cs.filter(c=>c.disabled).length
      };
    })()`);
    check('无默认选中分类', chipState.on, 0);
    check('分类名取站点真源', chipState.names, '民俗文化,诡事档案馆,恐怖映相馆,灵异求助,解梦,闲聊圈');
    check('已加入圈子可选', chipState.enabled, '民俗文化,恐怖映相馆,解梦');
    check('未加入圈子禁用数', chipState.disabled, 3);
    check('分类区标题', compose.catsTitle, '发到灵异圈 · 选择圈子（仅已加入可选）');
    const kinds = await cdp.evaluate(`Array.from(document.querySelectorAll('[data-action="compose-kind"]')).map(b=>b.textContent.trim()).join(',')`);
    check('发布类型两选项', kinds, '发到灵异圈,发故事');
    await cdp.evaluate(`(() => { document.querySelector('[data-kind="story"]').click(); return true; })()`);
    await sleep(500);
    const storyState = await cdp.evaluate(`(() => ({
      title:document.getElementById('cpCatsTitle').textContent,
      note:document.getElementById('cpNote').textContent,
      chips:Array.from(document.querySelectorAll('#cpChips .cp-chip')).map(c=>c.textContent.trim()).join(','),
      on:document.querySelectorAll('#cpChips .cp-chip.on').length
    }))()`);
    check('发故事分类区标题', storyState.title, '发到网站 · 选择故事分类');
    check('故事分类取站点真源', storyState.chips, '亲身经历,民间奇谈,灵异事件,未解之谜');
    check('故事分类默认不选', storyState.on, 0);
    assert(storyState.note.indexOf('createPost') >= 0, '发故事说明未指向 createPost');
    report.checks.push({ name: '发故事说明', actual: 'ok' });
    await cdp.evaluate(`(() => { const b=document.querySelector('#cpChips [data-id="16"]'); if(b) b.click(); return true; })()`);
    await sleep(150);
    check('故事分类可选中', await cdp.evaluate(`document.querySelector('#cpChips [data-id="16"]').classList.contains('on')`), true);
    await shot('story');
    await cdp.evaluate(`(() => { document.querySelector('[data-kind="circle"]').click(); return true; })()`);
    await sleep(150);
    const circleSrc = fs.readFileSync(path.join(ROOT, 'js', 'circle.js'), 'utf8');
    assert(!/tg-circle__post-btn/.test(circleSrc), '圈内旧「发动态」按钮未删除');
    assert(!/function openPost\(/.test(circleSrc), '旧发布底部弹层未删除');
    report.checks.push({ name: '圈内旧发动态入口已统一', actual: 'ok' });
    const profileSrc = fs.readFileSync(path.join(ROOT, 'js', 'profile.js'), 'utf8');
    const lvSet = new Set((profileSrc.match(/data-level="(\d+)"/g) || []).map(function (s) { return s.match(/\d+/)[0]; }));
    check('等级 18 档取色', lvSet.size, 18);
    assert(profileSrc.indexOf('rgba(0, 0, 0, .31)') >= 0, '称号色未取站点 rgba(0,0,0,.31)');
    report.checks.push({ name: '称号无底色灰字', actual: 'ok' });

    async function shot(name) {
      const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const p = path.join(ARTIFACTS, `v310_compose_${name}.png`);
      fs.writeFileSync(p, Buffer.from(r.data, 'base64'));
      report.screenshots.push(p);
    }
    // ---- 附件回归：信息流与详情层都要显示真实文件/视频 ----
    await cdp.evaluate(`(() => { TG.state.set({session:{ok:true}}); TG.app.go('circle'); return true; })()`);
    await sleep(1000);
    const fb = await cdp.evaluate(`(() => ({
      segs: Array.from(document.querySelectorAll('.fb-tabs button')).map(b=>b.textContent.trim()).join(','),
      cards: document.querySelectorAll('#circleFeed .fb-card').length,
      canvas: getComputedStyle(document.getElementById('screen-circle')).backgroundColor,
      radius: getComputedStyle(document.querySelector('.fb-card')).borderRadius
    }))()`);
    check('FB 三段', fb.segs, '为你推荐,灵异圈,热门');
    check('封面 URL 全局去重（同 URL 只出 1 卡）', fb.cards, 1);
    check('卡片 8px 圆角', fb.radius, '8px');
    check('圈子画布灰底', fb.canvas, 'rgb(24, 25, 26)');
    await shot('circle_feed');
    const att = await cdp.evaluate(`(() => ({
      file: document.querySelector('.tg-topic__file')?.textContent.trim() || '',
      video: !!document.querySelector('.tg-topic__video'),
      badge: document.querySelector('.tg-topic__video-badge')?.textContent.trim() || ''
    }))()`);
    check('信息流显示文件附件', att.file.indexOf('基督何许人也.pdf') >= 0, true);
    check('信息流显示视频附件', att.video, true);
    check('视频大小已格式化', att.badge.indexOf('7.2 MB') >= 0, true);
    await cdp.evaluate(`TG.circle.openTopic('61216'); true`);
    await sleep(600);
    const detailAtt = await cdp.evaluate(`(() => ({
      file: !!document.querySelector('#layer-circle .tg-topic__file'),
      video: !!document.querySelector('#layer-circle .tg-topic__video')
    }))()`);
    check('详情层显示文件附件', detailAtt.file, true);
    check('详情层显示视频附件', detailAtt.video, true);

    // ---- 评论完整性：圈子自动翻完全部页；故事要包含 ul.children 里的子回复 ----
    await sleep(1200);
    const circleComments = await cdp.evaluate(`Array.from(document.querySelectorAll('#layer-circle .tg-comment')).map(n=>n.textContent).join('|')`);
    check('圈子评论自动加载全部分页', (circleComments.match(/圈子评论[一二三]/g) || []).length, 3);
    await cdp.evaluate(`(() => { const b=document.querySelector('#layer-circle [data-action="close"]'); if(b) b.click(); return true; })()`);
    await sleep(200);
    await cdp.evaluate(`TG.social.comments.open('131578'); true`);
    await sleep(1200);
    const storyComments = await cdp.evaluate(`Array.from(document.querySelectorAll('.tg-cmt__text')).map(n=>n.textContent.trim()).join('|')`);
    check('故事评论含子回复', storyComments.indexOf('故事子回复') >= 0, true);
    check('故事评论含主评论', storyComments.indexOf('故事主评论') >= 0, true);
    await cdp.evaluate(`(() => { const b=document.querySelector('[data-action="close"][data-layer="comments"]'); if(b) b.click(); TG.app.go('compose'); return true; })()`);
    await sleep(400);

    await shot('dark');
    await cdp.evaluate(`(() => { document.getElementById('app').classList.add('light'); return true; })()`);
    await sleep(300);
    await shot('light');

    // 开屏动画定帧截图（?at=3400：太极聚合完成、字标显现）
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html?at=3400&v=${Date.now()}` });
    await sleep(3000);
    const ink = await cdp.evaluate(`(() => ({
      canvas: !!document.querySelector('#splashInk'),
      wm: !!document.querySelector('#splashWm svg'),
      visible: !document.getElementById('splash').hidden
    }))()`);
    check('开屏粒子画布已挂载', ink.canvas, true);
    check('开屏官网字标已挂载', ink.wm, true);
    check('QA 定帧保持开屏可见', ink.visible, true);
    await shot('splash_taiji');

    fs.writeFileSync(path.join(ARTIFACTS, 'v310_ui_report.json'), JSON.stringify(report, null, 2));
    console.log('V310_UI_VISUAL_CHECK: PASS');
    console.log(report.checks.map((c) => `  · ${c.name} = ${c.actual}`).join('\n'));
    console.log(report.screenshots.join('\n'));
  } finally {
    try { child.kill(); } catch (_) { /* noop */ }
    try { ws.close(); } catch (_) { /* noop */ }
    server.close();
  }
}

main().catch((err) => {
  console.error('V310_UI_VISUAL_CHECK: FAIL');
  console.error(err.message);
  process.exitCode = 1;
});
