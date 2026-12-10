#!/usr/bin/env node
/**
 * circle_browser_diag.js — 灵异圈「真机加载不出来」的真实浏览器诊断。
 *
 * 目标：不再静态分析，而是让 Edge headless 通过 CDP 真实加载整个 App，
 * 用 Fetch 域拦截并 mock 本地代理 /api/* 端点，模拟用户点击底部导航「灵异圈」，
 * 记录真实发出的网络请求/请求体/响应、控制台异常、最终 DOM 与截图。
 *
 * 用法：
 *   node tests/circle_browser_diag.js
 *   node tests/circle_browser_diag.js --status-delay=800   # 模拟登录探测慢于 Tab 点击
 *
 * 产物：tests/artifacts/circle_browser_<场景>.png + 控制台 JSON 摘要。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ARTIFACTS = path.join(__dirname, 'artifacts');
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const HTTP_PORT = 18765;
const CDP_PORT = 18766;

/** @returns {string} */
function findBrowser() {
  for (const p of EDGE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('未找到 Edge/Chrome 可执行文件');
}

/** 静态 HTTP 服务（避免 file:// 的 CORS / 相对路径限制）。 */
function startStaticServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.webmanifest': 'application/manifest+json',
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(HTTP_PORT, '127.0.0.1', () => resolve(server)));
}

/** 极简 CDP 客户端：id → Promise，事件回调。 */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
        return;
      }
      if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) {
          try { fn(msg.params); } catch (err) { console.error('[handler]', msg.method, err.message); }
        }
      }
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      return { __exception: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
    }
    return r.result.value;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 读取真实站点数据构造 mock 响应。 */
function loadFixtures() {
  const topics = JSON.parse(fs.readFileSync(path.join(ROOT, 'site_probe/topic_exact.json'), 'utf8'));
  const circles = JSON.parse(fs.readFileSync(path.join(ROOT, 'site_probe/circles.json'), 'utf8'));
  return { topics, circles };
}

async function main() {
  console.error('[diag] start');
  const argDelay = process.argv.find((a) => a.startsWith('--status-delay='));
  const statusDelay = argDelay ? Number(argDelay.split('=')[1]) || 0 : 0;
  const clickImmediately = process.argv.includes('--click-immediately');
  const scenario = clickImmediately ? 'cold_start_race' : (statusDelay > 0 ? `status_delay_${statusDelay}ms` : 'normal');
  fs.mkdirSync(ARTIFACTS, { recursive: true });

  const { topics, circles } = loadFixtures();
  console.error('[diag] fixtures ok');
  const server = await startStaticServer();
  console.error('[diag] static server ok');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-edge-'));
  const browser = spawn(findBrowser(), [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--hide-scrollbars',
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--window-size=390,844',
    'about:blank',
  ], { stdio: 'ignore' });
  console.error('[diag] browser spawned pid=' + browser.pid);

  try {
    // 等待 CDP 端口就绪
    let targets = null;
    for (let i = 0; i < 60; i += 1) {
      try {
        const txt = await new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${CDP_PORT}/json/list`, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => resolve(b));
          }).on('error', reject);
        });
        targets = JSON.parse(txt);
        if (targets && targets.length) break;
      } catch (_) { /* 继续等 */ }
      await sleep(200);
    }
    if (!targets || !targets.length) throw new Error('CDP 端口未就绪');
    console.error('[diag] CDP ready: ' + targets.length + ' targets');
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    console.error('[diag] target: ' + pageTarget.type + ' ' + pageTarget.url);
    const wsUrl = pageTarget.webSocketDebuggerUrl;
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const cdp = new CDP(ws);

    const logs = { requests: [], consoleErrors: [], exceptions: [] };
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'warning') {
        logs.consoleErrors.push({ type: p.type, args: p.args.map((a) => a.value || a.description || '') });
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      logs.exceptions.push({
        text: p.exceptionDetails.text,
        description: p.exceptionDetails.exception?.description || '',
        url: p.exceptionDetails.url,
        line: p.exceptionDetails.lineNumber,
      });
    });
    cdp.on('Network.responseReceived', (p) => {
      if (p.response.url.includes('/api/')) {
        logs.requests.push({ url: p.response.url, status: p.response.status });
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });

    // 拦截 /api/*，按真实 Kotlin 代理响应形状 mock
    cdp.on('Fetch.requestPaused', async (p) => {
      const req = p.request;
      const url = req.url || '';
      let body = null;
      try {
        if (url.includes('/api/call')) {
          const payload = JSON.parse(req.postData || '{}');
          const endpoint = payload.endpoint || '';
          logs.requests.push({ url, method: 'POST', endpoint, postData: payload });
          if (endpoint === 'getTopicList') {
            body = { ok: true, status: 200, data: topics.data };
          } else if (endpoint === 'getAllCircleData') {
            body = { ok: true, status: 200, data: circles };
          } else if (endpoint === 'getCircleTopCats') {
            body = { ok: true, status: 200, data: circles.tags || [] };
          } else {
            body = { ok: true, status: 200, data: [] };
          }
        } else if (url.includes('/api/status')) {
          logs.requests.push({ url, method: 'GET' });
          if (statusDelay > 0) await sleep(statusDelay);
          body = {
            ok: true,
            user: { id: 6007, name: 'Nerevia', avatar: '' },
            expiresAt: '2027-01-01T00:00:00.000Z',
          };
        } else if (url.includes('/api/tts/status')) {
          logs.requests.push({ url, method: 'GET' });
          body = { ok: false, engine: 'none', reason: 'unsupported' };
        } else if (url.includes('/api/sync')) {
          logs.requests.push({ url, method: 'POST' });
          body = { ok: true, count: 0 };
        } else {
          logs.requests.push({ url, method: req.method });
        }
        const responseHeaders = [
          { name: 'Content-Type', value: 'application/json; charset=utf-8' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Cache-Control', value: 'no-store' },
        ];
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders,
          body: Buffer.from(JSON.stringify(body || {})).toString('base64'),
        });
      } catch (err) {
        console.error('[mock error]', err.message);
        try { await cdp.send('Fetch.continueRequest', { requestId: p.requestId }); } catch (_) { /* noop */ }
      }
    });
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }],
    });

    // 真实加载整个 App
    const pageUrl = `http://127.0.0.1:${HTTP_PORT}/index.html?v=${Date.now()}`;
    await cdp.send('Page.navigate', { url: pageUrl });
    console.error('[diag] navigated');
    if (clickImmediately) {
      // 等 DOM 就绪但不等 probe：模拟用户冷启动后立刻点灵异圈
      for (let i = 0; i < 40; i += 1) {
        const ready = await cdp.evaluate('document.readyState === "complete" && !!window.TG');
        if (ready === true) break;
        await sleep(50);
      }
    } else {
      await sleep(2500);
    }

    const boot = await cdp.evaluate(`(() => {
      return {
        href: location.href,
        title: document.title,
        bodyHead: document.body ? document.body.innerHTML.slice(0, 200) : '',
        readyState: document.readyState,
        hasTG: !!window.TG,
        modules: window.TG ? Object.keys(window.TG).sort() : [],
        session: window.TG ? window.TG.state.get('session') : null,
        activeTab: window.TG ? window.TG.state.get('tab') : null,
        tabButtons: Array.from(document.querySelectorAll('[data-action="tab"]')).map(b => b.getAttribute('data-tab')),
        build: document.querySelector('meta[name="tg-asset-build"]')?.content || '',
        circleJsLoaded: !!document.querySelector('script[src*="circle.js"]'),
      };
    })()`);
    console.error('[diag] boot: ' + JSON.stringify(boot));

    // 模拟用户点击底部「灵异圈」Tab
    const clicked = await cdp.evaluate(`(() => { const b = document.querySelector('[data-tab="circle"]'); if (b) b.click(); return !!b; })()`);
    console.error('[diag] clicked circle tab: ' + clicked);
    await sleep(clickImmediately ? 3500 : 2500);

    const dom = await cdp.evaluate(`(() => {
      const screen = document.getElementById('screen-circle');
      const body = document.getElementById('circleBody');
      const bar = document.getElementById('circleBar');
      const cs = (el) => el ? (() => { const s = getComputedStyle(el); return {display:s.display, visibility:s.visibility, height:s.height, opacity:s.opacity}; })() : null;
      const rows = Array.from(screen ? screen.querySelectorAll('.tg-topic') : []);
      return {
        screenExists: !!screen,
        screenClass: screen ? screen.className : '',
        screenStyle: cs(screen),
        bodyStyle: cs(body),
        barStyle: cs(bar),
        barHTML: bar ? bar.innerHTML.slice(0, 500) : '',
        bodyHTMLLen: body ? body.innerHTML.length : 0,
        bodyHTMLHead: body ? body.innerHTML.slice(0, 800) : '',
        bodyText: body ? (body.innerText || '').slice(0, 500) : '',
        topicCount: rows.length,
        tgRowCount: screen ? screen.querySelectorAll('.tg-row').length : 0,
        firstTitle: rows[0] ? (rows[0].querySelector('.tg-topic__title') || {}).textContent : '',
        activeTab: window.TG ? window.TG.state.get('tab') : null,
        mounted: window.TG && window.TG.views ? window.TG.views.isMounted('circle') : null,
        session: window.TG ? window.TG.state.get('session') : null,
      };
    })()`);
    console.error('[diag] dom captured: topicCount=' + dom.topicCount + ' bodyLen=' + dom.bodyHTMLLen);

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const shotPath = path.join(ARTIFACTS, `circle_browser_${scenario}.png`);
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

    // 断言：数据加载成功 + 屏幕真的可见（这是用户看到的那一步）
    const checks = {
      'circle screen has is-active': String(dom.screenClass || '').indexOf('is-active') >= 0,
      'circle screen display=block': dom.screenStyle && dom.screenStyle.display === 'block',
      'circle screen has height': !!(dom.screenStyle && parseFloat(dom.screenStyle.height) > 0),
      'feed rendered 11 topics': dom.topicCount === 11,
      'first topic title correct': dom.firstTitle === '关于预知梦',
      'tab state is circle': dom.activeTab === 'circle',
      'no console errors': logs.consoleErrors.length === 0,
      'no JS exceptions': logs.exceptions.length === 0,
    };
    const failed = Object.keys(checks).filter((k) => !checks[k]);
    const summary = { scenario, statusDelay, pageUrl, boot, dom, logs, checks, pass: failed.length === 0, screenshot: shotPath };
    console.log(JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(ARTIFACTS, `circle_browser_${scenario}.json`), JSON.stringify(summary, null, 2));
    console.error(failed.length ? `[diag] FAIL: ${failed.join(', ')}` : '[diag] PASS: 灵异圈真实渲染可见，11 条动态正常显示');

    ws.close();
  } finally {
    browser.kill('SIGKILL');
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* 临时目录清理失败不影响诊断 */ }
  }
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exitCode = 1;
});
