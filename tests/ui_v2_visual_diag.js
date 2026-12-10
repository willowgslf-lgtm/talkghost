#!/usr/bin/env node
/**
 * ui_v2_visual_diag.js — 推特/X 风格 v2 换皮的真实浏览器渲染验证。
 *
 * 用 Edge headless + CDP 真实加载整个 App，mock /api/* 返回空数据，
 * 逐屏截图（发现 / 书库 / 收藏 / 我的 / 阅读页文末），并 dump 关键计算样式，
 * 验证：黑底+发丝线+X蓝、药丸控件、通栏行结构、字号缩放仍生效。
 *
 * 用法：node tests/ui_v2_visual_diag.js
 * 产物：tests/artifacts/ui_v2_*.png + tests/artifacts/ui_v2_report.json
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
];
const HTTP_PORT = 18785;
const CDP_PORT = 18786;

function findBrowser() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('未找到 Edge/Chrome 可执行文件');
}

function startStaticServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml',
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
          try { fn(msg.params); } catch (err) { console.error('[handler]', err.message); }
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
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      return { __exception: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
    }
    return r.result.value;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const server = await startStaticServer();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ui-v2-'));
  const browser = spawn(findBrowser(), [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', '--hide-scrollbars',
    `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`, '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore' });

  const report = { screenshots: [], styles: {}, errors: [], scaleCheck: {} };

  try {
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
    // Edge 会先列出多个扩展 background_page，必须选真正的 page 目标，否则截图永远挂起
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const cdp = new CDP(ws);
    cdp.on('Runtime.exceptionThrown', (p) => {
      report.errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    });

    console.error('[step] CDP connected');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    console.error('[step] domains enabled');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });

    cdp.on('Fetch.requestPaused', async (p) => {
      const url = p.request.url || '';
      let body = { ok: true, status: 200, data: [] };
      if (url.includes('/api/status')) body = { ok: false };
      if (url.includes('/api/tts/status')) body = { ok: false, engine: 'none' };
      try {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json; charset=utf-8' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: Buffer.from(JSON.stringify(body)).toString('base64'),
        });
      } catch (_) { /* noop */ }
    });
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }],
    });
    console.error('[step] fetch intercept enabled');

    await cdp.send('Page.navigate', {
      url: `http://127.0.0.1:${HTTP_PORT}/index.html?v=${Date.now()}`,
    });
    await sleep(3000);
    // 开屏是设备 chrome，不是 App UI：强制关闭以便截图内容页
    await cdp.evaluate(`(() => {
      const s = document.getElementById('splash');
      if (s) { s.hidden = true; s.classList.remove('is-open'); }
      return true;
    })()`);
    await sleep(500);
    console.error('[step] page loaded');

    async function shot(name) {
      const r = await cdp.send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: false,
      });
      const p = path.join(ARTIFACTS, `ui_v2_${name}.png`);
      fs.writeFileSync(p, Buffer.from(r.data, 'base64'));
      report.screenshots.push(p);
    }

    async function clickTab(tab) {
      await cdp.evaluate(`(() => {
        const b = document.querySelector('[data-tab="${tab}"]');
        if (b) b.click();
        return !!b;
      })()`);
      await sleep(900);
    }

    await shot('discover');
    console.error('[step] discover shot');
    // 亮色主题：确认明暗双 token 都齐全且可实时切换
    await cdp.evaluate(`(() => {
      document.getElementById('app').classList.add('light');
      return true;
    })()`);
    await sleep(400);
    await shot('discover_light');
    await cdp.evaluate(`(() => {
      document.getElementById('app').classList.remove('light');
      return true;
    })()`);
    await sleep(400);
    await clickTab('library');
    await shot('library');
    await clickTab('saved');
    await shot('saved');
    await clickTab('me');
    await shot('me');

    // 阅读页：打开第一篇文章并滚到文末（含社交条 / 作者卡 / 相关故事）
    const opened = await cdp.evaluate(`(() => {
      if (!window.TG || !TG.reader || !TG.data) return false;
      const list = TG.data.all();
      if (!list.length) return false;
      TG.reader.open(String(list[0].id));
      return String(list[0].id);
    })()`);
    await sleep(1200);
    await cdp.evaluate(`(() => {
      const s = document.querySelector('.tg-reader__scroll');
      if (s) s.scrollTop = s.scrollHeight;
      return !!s;
    })()`);
    await sleep(600);
    await shot('reader_end');

    // 计算样式：颜色 / 圆角 / 字号 / 通栏盒模型 / 缩放
    report.styles = await cdp.evaluate(`(() => {
      const cs = (sel, props) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const s = getComputedStyle(el);
        const out = {};
        props.forEach(p => { out[p] = s[p]; });
        const r = el.getBoundingClientRect();
        out._box = { x: Math.round(r.x), w: Math.round(r.width), h: Math.round(r.height) };
        return out;
      };
      const root = getComputedStyle(document.documentElement);
      const app = document.getElementById('app');
      const as = getComputedStyle(app);
      return {
        tokens: {
          bg: as.getPropertyValue('--bg').trim(),
          surface: as.getPropertyValue('--surface').trim(),
          line: as.getPropertyValue('--line').trim(),
          text: as.getPropertyValue('--text').trim(),
          text2: as.getPropertyValue('--text-2').trim(),
          accent: as.getPropertyValue('--accent').trim(),
          accentWeak: as.getPropertyValue('--accent-weak').trim(),
          danger: as.getPropertyValue('--danger').trim(),
          topbarH: root.getPropertyValue('--topbar-h').trim(),
          tabbarH: root.getPropertyValue('--tabbar-h').trim(),
          rPill: root.getPropertyValue('--r-pill').trim(),
          readerScale: root.getPropertyValue('--reader-scale').trim(),
          uiScale: root.getPropertyValue('--ui-scale').trim(),
        },
        app: cs('.tg-app', ['backgroundColor', 'color', 'fontSize', 'lineHeight', 'fontFamily']),
        topbar: cs('.tg-topbar', ['height', 'borderBottomColor', 'backgroundColor']),
        tabbar: cs('.tg-tabbar', ['height', 'borderTopColor', 'backgroundColor']),
        postRow: cs('.tg-feed .tg-post', ['borderBottomColor', 'backgroundColor', 'paddingLeft', 'paddingRight']),
        postTitle: cs('.tg-post__body .tg-post__title', ['fontSize', 'fontWeight', 'lineHeight', 'color']),
        btn: cs('.tg-btn', ['borderRadius', 'backgroundColor', 'fontSize']),
        readerTitle: cs('.tg-reader__h1', ['fontSize', 'fontWeight', 'fontFamily', 'color']),
        readerText: cs('.tg-reader__text', ['fontSize', 'lineHeight', 'fontFamily', 'color']),
        relatedRow: cs('.tg-layer--reader .tg-sec--related .tg-row', ['backgroundColor', 'width', 'marginLeft']),
        cover: cs('.tg-cover', ['borderRadius']),
        sheet: cs('.tg-sheet', ['borderRadius', 'boxShadow']),
      };
    })()`);

    // 字号缩放回归：把 --reader-scale 设为 1.3，比较标题与正文字号
    report.scaleCheck = await cdp.evaluate(`(() => {
      const q = (s) => { const e = document.querySelector(s); return e ? parseFloat(getComputedStyle(e).fontSize) : null; };
      const before = { title: q('.tg-row__title'), body: q('.tg-reader__text'), app: q('.tg-app') };
      document.documentElement.style.setProperty('--reader-scale', '1.3');
      const after = { title: q('.tg-row__title'), body: q('.tg-reader__text'), app: q('.tg-app') };
      document.documentElement.style.removeProperty('--reader-scale');
      return { before, after };
    })()`);

    console.log(JSON.stringify({ opened, ...report }, null, 2));
    fs.writeFileSync(path.join(ARTIFACTS, 'ui_v2_report.json'),
      JSON.stringify({ opened, ...report }, null, 2));

    ws.close();
  } finally {
    browser.kill('SIGKILL');
    server.close();
    // Edge 的 Crashpad 文件在进程退出瞬间仍被占用，清理失败不影响验证结果
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) { /* noop */ }
  }
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exitCode = 1;
});
