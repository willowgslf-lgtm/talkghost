#!/usr/bin/env node
/**
 * tts_hint_node_check.js — 用 Node 加载真实 js/player.js，验证纯云端 TTS 未配置时的提示行为。
 *
 * 覆盖：
 *   1. 未配置云端 TTS：主动点朗读 → 只弹友好提示，不进入 preparing / 不假播。
 *   2. 启动探测（tg:env）与仅打开文章：不弹提示（不误弹）。
 *   3. 音色面板：不展示假音色，给出可操作提示与「重新探测」入口。
 *
 * 用法：node tests/tts_hint_node_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const PLAYER = path.join(ROOT, 'js', 'player.js');
const ARTICLE = {
  id: 'tts-test-1',
  title: '朗读提示测试',
  author: '测试',
  paragraphs: ['这是一段用于朗读提示测试的正文内容，确保播放器能正常切段。']
};

/**
 * 在沙箱里加载真实 player.js。
 * @param {Object} caps 模拟的 TG.env.ttsCaps
 * @returns {{TG:Object, toasts:Array, handlers:Object, busHandlers:Object, sheetEl:Object}}
 */
function loadPlayer(caps) {
  const toasts = [];
  const handlers = {};
  const busHandlers = {};
  const sheetEl = { innerHTML: '' };

  const el = function () {
    return {
      innerHTML: '',
      textContent: '',
      value: '',
      disabled: false,
      style: { setProperty: function () {}, width: '' },
      setAttribute: function () {},
      getAttribute: function () { return null; },
      querySelector: function () { return null; },
      addEventListener: function () {},
      classList: { contains: function () { return false; }, toggle: function () {} }
    };
  };

  const sandbox = {
    console: console,
    Promise: Promise,
    Date: Date,
    Math: Math,
    Number: Number,
    String: String,
    Array: Array,
    Object: Object,
    JSON: JSON,
    Map: Map,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    navigator: { onLine: true, mediaSession: null },
    document: {
      readyState: 'complete',
      getElementById: function () { return null; },
      querySelector: function () { return null; },
      querySelectorAll: function () { return []; },
      addEventListener: function () {}
    },
    Audio: function () {},
    URL: { createObjectURL: function () { return 'blob:test'; }, revokeObjectURL: function () {} }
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
      layer: function (name) { return name === 'sheet' ? sheetEl : null; },
      stack: {
        push: function () {},
        pop: function () {},
        top: function () { return null; }
      },
      cover: function () { return ''; }
    },
    bus: {
      on: function (name, fn) { busHandlers[name] = fn; },
      emit: function () {}
    },
    state: { get: function () { return null; }, set: function () {} },
    store: { get: function () { return {}; }, set: function () {} },
    env: {
      ttsCaps: caps,
      probePromise: null,
      online: function () { return true; },
      probe: function () { return Promise.resolve(null); }
    },
    data: { byId: function () { return ARTICLE; } },
    reader: { highlight: function () {} },
    api: {},
    toast: function (msg, kind) { toasts.push({ msg: String(msg), kind: kind || '' }); }
  };
  sandbox.window.TG = TG;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(PLAYER, 'utf8'), sandbox, { filename: PLAYER });
  return { TG: TG, toasts: toasts, handlers: handlers, busHandlers: busHandlers, sheetEl: sheetEl };
}

const UNCONFIGURED_CAPS = {
  engine: 'system',
  ttsEngine: 'none',
  cloudConfigured: false,
  cloudAvailable: false,
  voices: [],
  reason: 'tts_not_configured',
  statusFields: {
    engine: 'none',
    cloudConfigured: false,
    cloudAvailable: false,
    localAvailable: false
  }
};

const CONFIGURED_CAPS = {
  engine: 'edge',
  ttsEngine: 'cloud',
  cloudConfigured: true,
  cloudAvailable: true,
  voices: [{ id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', tags: ['云端'] }],
  maxChars: 600,
  statusFields: { engine: 'cloud', cloudConfigured: true, cloudAvailable: true, localAvailable: false }
};

function run() {
  // 1. 未配置时点朗读：友好提示 + 不假播
  const a = loadPlayer(UNCONFIGURED_CAPS);
  a.TG.player.open(ARTICLE.id, { autoplay: true });
  assert.strictEqual(a.toasts.length, 1, '未配置时点朗读应只弹一条提示');
  assert.ok(a.toasts[0].msg.indexOf('朗读需要云端语音服务') === 0,
    '提示必须以「朗读需要云端语音服务」开头，实际：' + a.toasts[0].msg);
  assert.ok(a.toasts[0].msg.indexOf('联系管理员') >= 0, '提示应给出联系管理员的指引');
  assert.ok(a.toasts[0].msg.indexOf('重新探测音色') >= 0, '提示应给出重新探测的操作入口');
  assert.ok(!/没有可用|语音引擎|安装中文语音包/.test(a.toasts[0].msg), '不能出现生硬的引擎错误文案');
  assert.strictEqual(a.TG.player.state(), 'idle', '未配置时播放器应保持 idle，不进入 preparing/playing');
  // 面板里点「下段」也不能绕过总闸去启动系统语音
  a.TG.player.next();
  assert.strictEqual(a.TG.player.state(), 'idle', '未配置时点下段也不应启动播放');
  assert.ok(a.toasts.length >= 2 && a.toasts[1].msg.indexOf('朗读需要云端语音服务') === 0,
    '点下段应再次给出同样的友好提示');

  // 2. 启动探测 / 只打开文章（非 autoplay）：不弹提示
  const b = loadPlayer(UNCONFIGURED_CAPS);
  b.busHandlers['tg:env'] && b.busHandlers['tg:env'](UNCONFIGURED_CAPS);
  b.TG.player.open(ARTICLE.id, { autoplay: false, panel: false });
  assert.strictEqual(b.toasts.length, 0, '启动探测和打开文章都不应弹朗读提示');

  // 3. 音色面板：无假音色、有可操作提示与重新探测入口
  const c = loadPlayer(UNCONFIGURED_CAPS);
  c.handlers['player-voice'] && c.handlers['player-voice']();
  const html = c.sheetEl.innerHTML;
  assert.ok(html.indexOf('云端音色未启用') >= 0 || html.indexOf('朗读需要云端语音服务') >= 0,
    '音色面板应显示云端未配置的明确提示');
  assert.ok(html.indexOf('player-reprobe') >= 0, '音色面板应提供「重新探测音色」入口');
  assert.ok(html.indexOf('晓晓') < 0 && html.indexOf('晓伊') < 0, '未配置时不能展示假音色');

  // 4. 已配置云端时不应弹未配置提示（不误伤正常朗读）
  const d = loadPlayer(CONFIGURED_CAPS);
  d.TG.player.open(ARTICLE.id, { autoplay: false, panel: false });
  const unrelated = d.toasts.filter(function (t) { return t.msg.indexOf('朗读需要云端语音服务') >= 0; });
  assert.strictEqual(unrelated.length, 0, '云端已就绪时不应弹未配置提示');

  console.log('TTS_HINT_CHECK: PASS (4/4)');
}

try {
  run();
} catch (err) {
  console.error('TTS_HINT_CHECK: FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
}
