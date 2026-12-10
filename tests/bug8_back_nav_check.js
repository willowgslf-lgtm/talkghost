'use strict';
/**
 * bug8 动态验证脚本（临时，运行后删除）：
 * 1. 用 vm 加载真实 js/core.js（不是复制逻辑），测 TG.onBackRequest 在有层/无层两种状态的返回值。
 * 2. 用最小 DOM mock 加载真实 js/ui.js，验证 stack.push/pop 与 onBackRequest 联动可逐层回退。
 * 3. 用纯状态机模拟 MainActivity.handleRootBackPress 的时间判断（Kotlin 逻辑逐行等价）。
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const root = path.resolve(__dirname, '..');
let failed = 0;
function assert(cond, msg) {
  if (cond) {
    console.log('  PASS  ' + msg);
  } else {
    failed += 1;
    console.log('  FAIL  ' + msg);
  }
}

/* ---------- 最小浏览器 mock ---------- */
function makeSandbox() {
  const elements = {};
  function makeEl(id) {
    const el = {
      id: id,
      classList: {
        _s: {},
        add: function (c) { this._s[c] = true; },
        remove: function (c) { delete this._s[c]; },
        contains: function (c) { return !!this._s[c]; }
      },
      attrs: {},
      setAttribute: function (k, v) { this.attrs[k] = v; },
      getAttribute: function (k) { return this.attrs[k]; },
      style: { setProperty: function () {} },
      scrollTop: 0,
      innerHTML: '',
      hidden: false,
      textContent: ''
    };
    return el;
  }
  const documentMock = {
    readyState: 'complete',
    getElementById: function (id) {
      if (!elements[id]) elements[id] = makeEl(id);
      return elements[id];
    },
    querySelector: function () { return null; },
    createElement: function () { return makeEl('created'); },
    addEventListener: function () {},
    documentElement: { style: { setProperty: function () {} } },
    head: { appendChild: function () {} }
  };
  const historyMock = {
    state: { tg: 'root', seq: 0 },
    stack: [{ tg: 'root', seq: 0 }],
    pushState: function (s) {
      this.state = s;
      this.stack.push(s);
    },
    back: function () {
      if (this.stack.length > 1) {
        this.stack.pop();
        this.state = this.stack[this.stack.length - 1];
      }
      // 触发 popstate（同步模拟 WebView 的异步行为，足够验证逻辑）
      if (typeof this.onpop === 'function') {
        const cb = this.onpop;
        this.onpop = null;
        cb();
      }
    },
    replaceState: function (s) { this.state = s; this.stack[0] = s; }
  };
  const windowMock = {
    localStorage: {
      _d: {},
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
      setItem: function (k, v) { this._d[k] = String(v); },
      removeItem: function (k) { delete this._d[k]; },
      key: function (i) { return Object.keys(this._d)[i] || null; },
      length: 0
    },
    navigator: { onLine: true },
    history: historyMock,
    addEventListener: function (type, fn) {
      if (type === 'popstate') windowMock.history.onpop = fn;
    },
    requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    indexedDB: null
  };
  const sandbox = {
    window: windowMock,
    document: documentMock,
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Promise: Promise,
    Map: Map,
    Date: Date,
    Math: Math,
    Number: Number,
    String: String,
    Object: Object,
    Array: Array,
    RegExp: RegExp,
    JSON: JSON,
    Error: Error,
    navigator: windowMock.navigator,
    history: historyMock
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function load(sandbox, file) {
  const code = fs.readFileSync(path.join(root, file), 'utf8');
  vm.runInContext(code, sandbox, { filename: file });
}

/* ---------- 1 + 2：真实 core.js + 真实 ui.js ---------- */
console.log('\n[1] 真实 core.js 的 TG.onBackRequest 定义');
const sb = makeSandbox();
load(sb, 'js/core.js');
const TG = sb.window.TG;
assert(typeof TG.onBackRequest === 'function', 'TG.onBackRequest 已定义（原生 evaluateJavascript 不再拿到 false）');
assert(typeof TG.ui === 'undefined', 'core.js 定义阶段未提前引用 TG.ui（延迟到调用时）');

console.log('\n[2] 加载真实 ui.js，验证与导航栈联动');
load(sb, 'js/ui.js');
assert(TG.ui && typeof TG.ui.stack.pop === 'function', 'TG.ui.stack.pop 已挂载');
TG.ui.init(); // 注册 popstate + replaceState(root)

console.log('\n[3] onBackRequest 返回值：无层 / 有层');
TG.state.set({ overlay: [] });
let r = TG.onBackRequest();
assert(r === 'false', 'overlay 为空（已在根）→ 返回字符串 "false"，交给原生退出逻辑，实际=' + JSON.stringify(r));

TG.ui.stack.push('reader');
r = TG.onBackRequest();
assert(r === 'true', '有 1 层覆盖层 → 返回字符串 "true"（原生不退出），实际=' + JSON.stringify(r));
assert(TG.state.get('overlay').length === 0, '返回 true 的同时确实关掉了最上层（overlay 归零）');

console.log('\n[4] 逐层退回：多层覆盖层一次只关一层');
TG.ui.stack.push('reader');
TG.ui.stack.push('comments');
TG.ui.stack.push('sheet');
assert(TG.state.get('overlay').length === 3, '压入 3 层，overlay 长度=3');
r = TG.onBackRequest();
assert(r === 'true' && TG.state.get('overlay').length === 2, '第 1 次返回：关 sheet，剩 2 层');
r = TG.onBackRequest();
assert(r === 'true' && TG.state.get('overlay').length === 1, '第 2 次返回：关 comments，剩 1 层');
r = TG.onBackRequest();
assert(r === 'true' && TG.state.get('overlay').length === 0, '第 3 次返回：关 reader，栈空');
r = TG.onBackRequest();
assert(r === 'false', '第 4 次返回（已到根）→ "false"，此时才交给原生退出确认');

console.log('\n[5] 健壮性：TG.ui 未就绪 / pop 抛异常');
TG.ui = undefined;
TG.state.set({ overlay: [{ name: 'reader' }] });
r = TG.onBackRequest();
assert(r === 'false', 'TG.ui 未就绪时安全返回 "false"，不抛异常');

TG.ui = { stack: { pop: function () { throw new Error('boom'); } } };
TG.state.set({ overlay: [{ name: 'reader' }] });
r = TG.onBackRequest();
assert(r === 'false', 'stack.pop 抛错时 catch 兜底返回 "false"，返回键不失效');

/* ---------- 3：原生时间判断逻辑（逐行等价模拟） ---------- */
console.log('\n[6] MainActivity.handleRootBackPress 时间判断（Kotlin 逻辑等价）');
const INTERVAL = 2000;
let last = 0;
let dialogs = 0;
let toasts = 0;
function rootBack(now) {
  if (last > 0 && now - last < INTERVAL) {
    last = 0;
    dialogs += 1;
  } else {
    last = now;
    toasts += 1;
  }
}
last = 0; dialogs = 0; toasts = 0;
rootBack(10000);
assert(dialogs === 0 && toasts === 1, '单次返回：不弹框，只 Toast「再按一次退出」');
rootBack(11000);
assert(dialogs === 1, '2 秒内第二次返回：弹「是否退出」确认框');
rootBack(11500);
assert(dialogs === 1 && toasts === 2, '弹框后第三次返回：不重复弹框（计时已重置），只 Toast');

last = 0; dialogs = 0; toasts = 0;
rootBack(20000);
rootBack(22500);
assert(dialogs === 0 && toasts === 2, '间隔 2500ms >= 2000ms：两次都不弹框');

last = 0; dialogs = 0; toasts = 0;
rootBack(30000);
// 中间前端成功关层：原生 value=="true" 分支 return，不调用 rootBack、不更新 last
rootBack(30900);
assert(dialogs === 1, '中间前端关层不重置计时：900ms 后回到根再按仍弹框');

console.log('\n===== 结果：' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' =====');
process.exitCode = failed === 0 ? 0 : 1;
