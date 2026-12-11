#!/usr/bin/env node
/**
 * tts_offline_hint_check.js — 用 Node VM 加载真实 js/player.js，复现真机截图场景：
 *   caps 来自 /api/tts/status 的真实结构（cloudAvailable=false + localAvailable=true），
 *   当前音色已是「晓文（离线）」。
 *
 * 断言：
 *   1. 点朗读必须真的调用 TG.api.tts（/api/tts 请求发出），不能被提示逻辑短路；
 *   2. 绝不弹「可在音色里选择晓文（离线）」这种自相矛盾的提示；
 *   3. 云端音色 + 两层都不可用时仍给准确提示；
 *   4. 全屏播放器打开时 toast 被 CSS 移到顶部，不遮挡播放键。
 *
 * 用法：node tests/tts_offline_hint_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const PLAYER = path.join(ROOT, 'js', 'player.js');
const CSS = path.join(ROOT, 'styles.css');

const ARTICLE = {
  id: 'tts-offline-hint-1',
  title: '昨晚闹鬼',
  author: '黎渝',
  paragraphs: ['大概是这样的，昨天晚上我起来上厕所，厕所离房间特别远。']
};

/** 真机 /api/tts/status 在「云端不可用 + 离线模型就绪」时的真实结构。 */
const OFFLINE_CAPS = {
  engine: 'edge',
  ttsEngine: 'local',
  cloudConfigured: true,
  cloudAvailable: false,
  localAvailable: true,
  voices: [{ id: 'xiaowen_offline', name: '晓文（离线）', gender: '女', tags: ['离线可用', '本地', '女声'] }],
  maxChars: 600,
  statusFields: {
    engine: 'local',
    cloudConfigured: true,
    cloudAvailable: false,
    localAvailable: true
  }
};

/** 两层都不可用：模拟尚未下载离线包且 mimo 未识别。 */
const NOTHING_CAPS = {
  engine: 'system',
  ttsEngine: 'none',
  cloudConfigured: true,
  cloudAvailable: false,
  localAvailable: false,
  voices: [],
  reason: 'tts_unavailable',
  statusFields: {
    engine: 'none',
    cloudConfigured: true,
    cloudAvailable: false,
    localAvailable: false
  }
};

/**
 * 在沙箱里加载真实 player.js。
 * @param {Object} caps TG.env.ttsCaps
 * @param {string} voice 当前保存的音色 id
 * @returns {{TG:Object, toasts:Array, ttsCalls:Array, handlers:Object}}
 */
function loadPlayer(caps, voice) {
  const toasts = [];
  const ttsCalls = [];
  const handlers = {};
  const busHandlers = {};

  const el = function () {
    return {
      innerHTML: '', textContent: '', value: '', disabled: false,
      style: { setProperty: function () {}, width: '' },
      setAttribute: function () {}, getAttribute: function () { return null; },
      querySelector: function () { return null; },
      addEventListener: function () {},
      classList: { contains: function () { return false; }, toggle: function () {} }
    };
  };

  function FakeAudio() {
    this.addEventListener = function (type, fn) {
      if (type === 'loadedmetadata') setImmediate(function () { fn(); });
    };
    this.play = function () { return Promise.resolve(); };
    this.pause = function () {};
    this.removeAttribute = function () {};
    this.load = function () {};
  }

  const sandbox = {
    console: console, Promise: Promise, Date: Date, Math: Math, Number: Number,
    String: String, Array: Array, Object: Object, JSON: JSON, Map: Map,
    setImmediate: setImmediate, setTimeout: setTimeout, clearTimeout: clearTimeout,
    setInterval: setInterval, clearInterval: clearInterval,
    navigator: { onLine: true, mediaSession: null },
    document: {
      readyState: 'complete',
      getElementById: function () { return null; },
      querySelector: function () { return null; },
      querySelectorAll: function () { return []; },
      addEventListener: function () {}
    },
    Audio: FakeAudio,
    URL: { createObjectURL: function () { return 'blob:test'; }, revokeObjectURL: function () {} },
    Response: function () {}
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = function () {};
  sandbox.window.TextEncoder = TextEncoder;
  sandbox.window.crypto = { subtle: { digest: function () { return Promise.resolve(new ArrayBuffer(32)); } } };
  sandbox.window.caches = undefined;
  sandbox.window.speechSynthesis = undefined;
  sandbox.window.MediaMetadata = undefined;
  sandbox.window.SpeechSynthesisUtterance = undefined;

  const TG = {
    util: {
      esc: function (s) { return String(s === undefined || s === null ? '' : s); },
      icon: function () { return ''; },
      num: function (v) {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      },
      clamp: function (v, a, b) { return Math.min(b, Math.max(a, v)); },
      pad2: function (n) { return String(n).padStart(2, '0'); }
    },
    ui: {
      on: function (name, fn) { handlers[name] = fn; },
      layer: function () { return el(); },
      stack: { push: function () {}, pop: function () {}, top: function () { return null; } },
      cover: function () { return ''; }
    },
    bus: { on: function (name, fn) { busHandlers[name] = fn; }, emit: function () {} },
    state: { get: function () { return null; }, set: function () {} },
    store: {
      get: function (key) { return key === 'player' ? { voice: voice, rate: 1 } : {}; },
      set: function () {}
    },
    env: {
      ttsCaps: caps,
      probePromise: null,
      online: function () { return true; },
      probe: function () { return Promise.resolve(null); }
    },
    data: { byId: function () { return ARTICLE; } },
    reader: { highlight: function () {} },
    api: {
      tts: function (params) {
        ttsCalls.push(params);
        return Promise.resolve({ ok: true, data: { size: 4096 }, cacheKey: 'k-' + ttsCalls.length });
      }
    },
    toast: function (msg, kind) { toasts.push({ msg: String(msg), kind: kind || '' }); }
  };
  sandbox.window.TG = TG;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(PLAYER, 'utf8'), sandbox, { filename: PLAYER });
  return { TG: TG, toasts: toasts, ttsCalls: ttsCalls, handlers: handlers, busHandlers: busHandlers };
}

const MISLEADING = '可在「音色」里选择「晓文（离线）」';

async function run() {
  // 1. 截图场景：当前就是晓文（离线），云端不可用但离线可用 → 必须真的发 /api/tts，且不弹误导提示。
  const a = loadPlayer(OFFLINE_CAPS, 'xiaowen_offline');
  a.TG.player.open(ARTICLE.id, { autoplay: true, panel: false });
  await new Promise(function (r) { setTimeout(r, 20); });
  assert.ok(a.ttsCalls.length >= 1, '已选离线音色且离线就绪时必须调用 TG.api.tts（/api/tts）');
  assert.strictEqual(a.ttsCalls[0].voice, 'xiaowen_offline', '应把离线音色 id 传给后端');
  assert.strictEqual(a.toasts.filter(function (t) { return t.msg.indexOf(MISLEADING) >= 0; }).length, 0,
    '已用晓文（离线）时绝不能再提示切到晓文（离线）');

  // 2. 两层都不可用 + 当前云端音色：仍给准确提示，且文案不含误导的「正在使用离线朗读」。
  const b = loadPlayer(NOTHING_CAPS, 'mimo:冰糖');
  b.TG.player.open(ARTICLE.id, { autoplay: true, panel: false });
  assert.strictEqual(b.ttsCalls.length, 0, '两层都不可用时不应伪造音频请求');
  assert.ok(b.toasts.length >= 1, '两层都不可用时应给出提示');
  assert.ok(b.toasts[0].msg.indexOf('正在使用离线朗读') < 0,
    '并未在离线朗读时不能说「正在使用离线朗读」');

  // 3. toast 在全屏播放器打开时必须移到顶部，不能压住中央播放键。
  const css = fs.readFileSync(CSS, 'utf8');
  assert.ok(/\.tg-app:has\(\.tg-layer--player\.is-open\)\s+\.tg-toast\s*\{[^}]*top:/.test(css),
    'styles.css 必须有播放器打开时把 toast 移到顶部的规则');

  console.log('TTS_OFFLINE_HINT_CHECK: PASS (3/3)');
  // player.js 内部有播放进度定时器，验证完成后主动退出，避免测试进程挂住。
  process.exit(0);
}

run().catch(function (err) {
  console.error('TTS_OFFLINE_HINT_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
