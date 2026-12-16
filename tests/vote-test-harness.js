#!/usr/bin/env node
/**
 * vote-test-harness.js — 评论点赞 / 链接点赞专项测试的沙箱基础设施。
 *
 * 只测试源码行为，不联网、不落凭证：用 vm 沙箱加载 api.js / social.js /
 * circle.js / links.js，注入最小 TG 基础设施与可控 fetch，暴露内部函数供断言。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = {
  api: path.join(ROOT, 'js', 'api.js'),
  social: path.join(ROOT, 'js', 'social.js'),
  circle: path.join(ROOT, 'js', 'circle.js'),
  links: path.join(ROOT, 'js', 'links.js')
};

function read(name) {
  return fs.readFileSync(FILES[name], 'utf8').replace(/\r\n/g, '\n');
}

/** 在 IIFE 结束前注入测试用导出（只作用于沙箱里的源码副本）。 */
function injectExports(source, anchor, snippet) {
  if (source.indexOf(anchor) < 0) throw new Error('测试注入锚点丢失: ' + anchor);
  return source.replace(anchor, snippet + '\n' + anchor);
}

function parseAttrs(text) {
  const out = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m = re.exec(String(text || ''));
  while (m) {
    out[m[1]] = m[2];
    m = re.exec(String(text || ''));
  }
  return out;
}

function element(attrs, html) {
  const own = attrs || {};
  const classes = new Set(String(own.class || '').split(/\s+/).filter(Boolean));
  return {
    innerHTML: html || '',
    textContent: html || '',
    attrs: Object.assign({}, own),
    getAttribute: function (k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? String(this.attrs[k]) : null;
    },
    setAttribute: function (k, v) { this.attrs[k] = String(v); },
    addEventListener: function () {},
    classList: {
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      contains: function (c) { return classes.has(c); },
      toggle: function (c) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
    },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    scrollIntoView: function () {}
  };
}

/** 容器桩：从 innerHTML 里按 data-action 解析按钮，供 hydrate 逻辑断言。 */
function container() {
  const el = element();
  el.querySelectorAll = function (sel) {
    const html = String(el.innerHTML || '');
    const out = [];
    const isVoteSel = sel.indexOf('data-action') >= 0;
    if (!isVoteSel && sel !== 'button') return out;
    const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
    let m = re.exec(html);
    while (m) {
      const attrs = parseAttrs(m[1]);
      if (isVoteSel) {
        const want = sel.indexOf('cmt-vote') >= 0 ? 'cmt-vote' : 'link-vote';
        if (attrs['data-action'] !== want) { m = re.exec(html); continue; }
      }
      const inner = m[2];
      const btn = element(attrs, inner);
      const countCls = attrs['data-action'] === 'cmt-vote'
        ? 'tg-cmtvote__count' : 'tg-link__vote-count';
      btn.querySelector = function (sub) {
        if (sub !== '.' + countCls) return null;
        const cm = new RegExp('<span class="' + countCls + '">([\\s\\S]*?)</span>').exec(inner);
        return cm ? element({}, cm[1]) : null;
      };
      out.push(btn);
      m = re.exec(html);
    }
    return out;
  };
  return el;
}

/**
 * 创建沙箱。
 * @param {{addon?:boolean,session?:boolean,online?:boolean,
 *   responder?:function,circle?:boolean,links?:boolean}} options
 */
function createHarness(options) {
  const opts = options || {};
  const RealDate = Date;
  let now = 1730000000000;
  let online = opts.online !== false;
  let addonOn = opts.addon === true;
  const sessionOk = opts.session !== false;
  const calls = [];
  const toasts = [];
  const authOpens = [];
  const windowOpens = [];
  const handlers = {};
  const busHandlers = {};
  const storage = {};
  const responder = opts.responder || function () { return { ok: true, status: 200, data: null }; };

  function MockDate() { return new RealDate(now); }
  MockDate.now = function () { return now; };
  MockDate.parse = RealDate.parse;
  MockDate.UTC = RealDate.UTC;
  MockDate.prototype = RealDate.prototype;

  const els = { cComments: container(), layer: element(), root: container() };
  const doc = {
    getElementById: function (id) { return els[id] || null; },
    querySelector: function (sel) { return sel === '.tg-link__grid' ? els.root : null; },
    querySelectorAll: function () { return []; },
    createElement: function () { return element(); },
    addEventListener: function () {}
  };

  function storageGet(key, fallback) {
    const k = 'tg_' + key;
    if (!Object.prototype.hasOwnProperty.call(storage, k)) return fallback;
    try { return JSON.parse(storage[k]); } catch (err) { return fallback; }
  }
  function storageSet(key, value) {
    try { storage['tg_' + key] = JSON.stringify(value); return true; } catch (err) { return false; }
  }

  const TG = {
    util: {
      esc: function (s) {
        return String(s === null || s === undefined ? '' : s)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;')
          .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      },
      icon: function (n) { return '<i class="icon ' + n + '"></i>'; },
      num: function (v) {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      },
      today: function () { return '2026-12-16'; }
    },
    normalize: {
      safeText: function (v) {
        return String(v === null || v === undefined ? '' : (v.rendered || v))
          .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      },
      safeUrl: function (v) {
        const s = String(v === null || v === undefined ? '' : v);
        return /^https?:\/\//.test(s) ? s : '';
      },
      numId: function (v) {
        const m = /(\d+)/.exec(String(v === null || v === undefined ? '' : v));
        return m ? m[1] : '';
      }
    },
    ui: {
      on: function (action, fn) { handlers[action] = fn; },
      avatar: function (name) { return '<span class="tg-avatar" data-name="' + name + '"></span>'; },
      empty: function (o) { return '<div class="tg-empty">' + String((o && o.title) || '') + '</div>'; },
      skeleton: function (k) { return '<div class="tg-skeleton" data-kind="' + k + '"></div>'; },
      layer: function () { return els.layer; },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } }
    },
    state: {
      get: function (key) { return key === 'session' ? { ok: sessionOk, user: { id: 1371 } } : null; },
      set: function () {}
    },
    store: { get: storageGet, set: storageSet, del: function (k) { delete storage['tg_' + k]; } },
    bus: {
      on: function (evt, fn) { (busHandlers[evt] = busHandlers[evt] || []).push(fn); },
      emit: function (evt, payload) {
        (busHandlers[evt] || []).forEach(function (fn) { fn(payload); });
      }
    },
    env: { online: function () { return online; } },
    addon: { on: function () { return addonOn; } },
    toast: function (msg, kind) { toasts.push({ msg: String(msg), kind: kind || '' }); },
    overlays: { auth: { open: function (o) { authOpens.push(o || {}); } } },
    app: { go: function () {} },
    reader: { open: function () {} },
    views: { isMounted: function () { return false; }, update: function () {} },
    calendar: { load: function () { return Promise.resolve(null); } }
  };

  function mkResp(body) {
    return {
      status: 200,
      ok: true,
      text: function () { return Promise.resolve(JSON.stringify(body)); },
      headers: { get: function () { return ''; } }
    };
  }

  const sandbox = {
    console: console,
    JSON: JSON, Promise: Promise, Object: Object, Array: Array, String: String,
    Number: Number, Boolean: Boolean, Map: Map, Set: Set, RegExp: RegExp,
    Error: Error, Math: Math, isNaN: isNaN, isFinite: isFinite,
    parseInt: parseInt, parseFloat: parseFloat,
    encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
    setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate,
    Date: MockDate,
    document: doc,
    open: function (url, target) { windowOpens.push({ url: String(url), target: String(target) }); return {}; },
    fetch: function (url, init) {
      let payload = {};
      try { payload = JSON.parse((init && init.body) || '{}'); } catch (err) { payload = {}; }
      calls.push({
        url: String(url), endpoint: String(payload.endpoint || ''),
        path: String(payload.path || ''), params: payload
      });
      let body;
      try {
        body = responder(payload);
      } catch (err) {
        body = { ok: false, status: 500, message: 'responder error' };
      }
      return Promise.resolve(body).then(function (b) {
        return mkResp(b === undefined || b === null ? {} : b);
      });
    }
  };
  sandbox.window = sandbox;
  sandbox.TG = TG;
  sandbox.window.TG = TG;
  vm.createContext(sandbox);

  vm.runInContext(read('api'), sandbox, { filename: FILES.api });
  vm.runInContext(read('social'), sandbox, { filename: FILES.social });

  if (opts.circle !== false) {
    const src = injectExports(
      read('circle'),
      '  TG.circle = {\n    mount: mount,',
      '  window.__voteTest = { commentHTML: commentHTML, normalizeComment: normalizeComment, ' +
      'renderComments: renderComments, hydrateCmtVotes: hydrateCmtVotes, ago: ago, ' +
      'authorPresetKey: authorPresetKey };'
    );
    vm.runInContext(src, sandbox, { filename: FILES.circle });
  }
  if (opts.links !== false) {
    const src = injectExports(
      read('links'),
      '  TG.links = {\n    list: list,',
      '  window.__voteTest = Object.assign(window.__voteTest || {}, { ' +
      'linkCardHTML: linkCardHTML, normalizeLink: normalizeLink, ' +
      'hydrateLinkVotes: hydrateLinkVotes, hydrateVotes: hydrateVotes });'
    );
    vm.runInContext(src, sandbox, { filename: FILES.links });
  }

  return {
    TG: TG,
    els: els,
    calls: calls,
    toasts: toasts,
    authOpens: authOpens,
    windowOpens: windowOpens,
    handlers: handlers,
    busHandlers: busHandlers,
    storage: storage,
    t: function () { return sandbox.__voteTest || {}; },
    /** 在沙箱里执行测试辅助代码（如基线 commentHTML 副本）。 */
    run: function (code) { return vm.runInContext(code, sandbox); },
    setAddon: function (v) { addonOn = !!v; },
    setOnline: function (v) { online = !!v; },
    advance: function (ms) { now += Number(ms) || 0; },
    now: function () { return now; },
    fire: function (action, attrs) {
      const fn = handlers[action];
      if (typeof fn !== 'function') throw new Error('未注册 data-action="' + action + '"');
      return fn(element(attrs));
    },
    emit: function (evt, payload) {
      (busHandlers[evt] || []).forEach(function (fn) { fn(payload); });
    },
    endpoints: function (name) {
      return calls.filter(function (c) { return c.endpoint === name || c.path === name; });
    },
    settle: function (rounds) {
      let p = Promise.resolve();
      for (let i = 0; i < (rounds || 80); i += 1) {
        p = p.then(function () { return new Promise(function (r) { setImmediate(r); }); });
      }
      return p;
    }
  };
}

module.exports = { createHarness: createHarness, element: element, container: container, ROOT: ROOT };
