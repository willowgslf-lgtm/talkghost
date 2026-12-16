/**
 * core.js — 基础设施层。
 *
 * 职责（单一）：
 *   1. 工具函数（转义 / 图标 / 时间 / 防抖节流）
 *   2. localStorage 封装（统一 tg_ 前缀）
 *   3. 事件总线
 *   4. 唯一可变状态容器 TG.state（key 级订阅）
 *   5. 环境与能力探测（在线 / 代理 / TTS）
 *   6. Toast
 *   7. 阅读偏好读写与应用
 *   8. 调试注入口（?demo=mission / mission-unknown / offline）
 *
 * 不涉及任何 DOM 结构渲染，渲染一律在 ui/views 层。
 */
(function (TG) {
  'use strict';

  /* ==========================================================================
   * 1. 工具函数
   * ========================================================================== */

  const ESC_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  };

  /**
   * HTML 转义。任何外部数据（站点标题、作者名、评论）进入 innerHTML 前必须过这里。
   * @param {*} value
   * @returns {string}
   */
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ESC_MAP[ch];
    });
  }

  /**
   * 生成 sprite 图标引用。
   *
   * 兼容两种调用写法（历史上调用点混用过 'i-back' 与 'back'）：
   * 传 'i-back' 与 'back' 都产出 `#i-back`，避免出现 `#i-i-back` 导致图标全灭。
   * @param {string} name 图标名，可带或不带 `i-` 前缀
   * @param {string} [extraCls]
   * @returns {string}
   */
  function icon(name, extraCls) {
    const raw = String(name == null ? '' : name).trim();
    const key = raw.indexOf('i-') === 0 ? raw.slice(2) : raw;
    return '<svg class="icon' + (extraCls ? ' ' + extraCls : '') + '" aria-hidden="true">' +
      '<use href="#i-' + key + '"/></svg>';
  }

  /** 拼接非空 class 片段。 */
  function cls() {
    const parts = [];
    for (let i = 0; i < arguments.length; i += 1) {
      const v = arguments[i];
      if (v) parts.push(v);
    }
    return parts.join(' ');
  }

  /**
   * 严格数字判定：缺失 / 空串 / 非法值一律返回 null（禁止用 0 冒充未知）。
   * @param {*} value
   * @returns {number|null}
   */
  function num(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /** 两位补零。 */
  function pad2(n) {
    const v = Number(n) || 0;
    return v < 10 ? '0' + v : String(v);
  }

  /** 取首个非空白字符，用于封面/头像缺图占位。 */
  function firstChar(text) {
    const t = String(text == null ? '' : text).replace(/[\s\u3000]/g, '');
    return t ? t.charAt(0) : '灵';
  }

  /**
   * 解析站点日期串（"YYYY-MM-DD HH:mm:ss" / ISO），返回本地 Date。
   * @param {string} str
   * @returns {Date}
   */
  function parseDate(str) {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/.exec(String(str || ''));
    if (!m) return new Date(0);
    return new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4] || 0),
      Number(m[5] || 0)
    );
  }

  /** "2026-12-07 02:13:00" → "2026-12-07" */
  function fmtDate(str) {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(str || ''));
    if (!m) return '';
    return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
  }

  /** "2026-12-07 02:13:00" → "2026 年 12 月" */
  function fmtMonth(str) {
    const m = /^(\d{4})-(\d{1,2})/.exec(String(str || ''));
    if (!m) return '';
    return m[1] + ' 年 ' + Number(m[2]) + ' 月';
  }

  /** Date | ISO 串 | 毫秒 → "21:04" */
  function fmtHM(value) {
    let d;
    if (value instanceof Date) d = value;
    else if (typeof value === 'number') d = new Date(value);
    else d = new Date(String(value || ''));
    if (Number.isNaN(d.getTime())) return '';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** 字节数 → "12.4 MB" */
  function fmtSize(bytes) {
    const n = num(bytes);
    if (n === null) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  /** 本地今日日期 "YYYY-MM-DD"。 */
  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  /** 当前 ISO 时间戳。 */
  function nowISO() {
    return new Date().toISOString();
  }

  function clamp(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  /** 防抖（尾部触发）。 */
  function debounce(fn, wait) {
    let timer = 0;
    return function debounced() {
      const args = arguments;
      const self = this;
      clearTimeout(timer);
      timer = setTimeout(function () {
        fn.apply(self, args);
      }, wait);
    };
  }

  /** 节流（首帧触发 + 尾部补一次）。 */
  function throttle(fn, wait) {
    let last = 0;
    let timer = 0;
    return function throttled() {
      const args = arguments;
      const self = this;
      const now = Date.now();
      const rest = wait - (now - last);
      if (rest <= 0) {
        clearTimeout(timer);
        timer = 0;
        last = now;
        fn.apply(self, args);
        return;
      }
      if (!timer) {
        timer = setTimeout(function () {
          last = Date.now();
          timer = 0;
          fn.apply(self, args);
        }, rest);
      }
    };
  }

  /** 下一帧执行（不可用时退化为 0 延时）。 */
  function raf(fn) {
    if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(fn);
    return setTimeout(fn, 16);
  }

  /** 正则元字符转义。 */
  function escRe(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * 关键词高亮：先转义，再用 <mark> 包裹命中片段（搜索页专用）。
   * @param {string} text
   * @param {string} kw
   * @returns {string}
   */
  function mark(text, kw) {
    const safe = esc(text);
    const key = String(kw == null ? '' : kw).trim();
    if (!key) return safe;
    const re = new RegExp(escRe(esc(key)), 'gi');
    return safe.replace(re, function (hit) {
      return '<mark>' + hit + '</mark>';
    });
  }

  TG.util = {
    esc: esc,
    icon: icon,
    cls: cls,
    num: num,
    pad2: pad2,
    firstChar: firstChar,
    parseDate: parseDate,
    fmtDate: fmtDate,
    fmtMonth: fmtMonth,
    fmtHM: fmtHM,
    fmtSize: fmtSize,
    today: today,
    nowISO: nowISO,
    clamp: clamp,
    debounce: debounce,
    throttle: throttle,
    raf: raf,
    mark: mark
  };

  /* ==========================================================================
   * 2. localStorage（统一 tg_ 前缀，键名不带前缀）
   * ========================================================================== */

  const PREFIX = 'tg_';

  const store = {
    /**
     * @param {string} key 逻辑键（不含 tg_ 前缀）
     * @param {*} fallback 解析失败或不存在时的返回值
     */
    get: function (key, fallback) {
      try {
        const raw = window.localStorage.getItem(PREFIX + key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (err) {
        return fallback;
      }
    },
    /**
     * 写入本地存储。
     * @returns {boolean} 成功 true；隐私模式 / 配额超限失败时返回 false（调用方可据此提示用户）。
     *   现有不检查返回值的调用方行为不变，保持向后兼容。
     */
    set: function (key, value) {
      try {
        window.localStorage.setItem(PREFIX + key, JSON.stringify(value));
        return true;
      } catch (err) {
        /* 隐私模式 / 配额超限：降级为内存态，返回 false 让调用方给出可见提示 */
        return false;
      }
    },
    del: function (key) {
      try {
        window.localStorage.removeItem(PREFIX + key);
      } catch (err) {
        /* ignore */
      }
    },
    /** 统计 tg_ 键占用字节数（我的页「离线缓存」用）。 */
    bytes: function () {
      let total = 0;
      try {
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (key && key.indexOf(PREFIX) === 0) {
            total += String(window.localStorage.getItem(key) || '').length * 2;
          }
        }
      } catch (err) {
        return null;
      }
      return total;
    }
  };

  TG.store = store;

  /* ==========================================================================
   * 2b. 媒体大对象（IndexedDB 主存 / localStorage 兜底）
   *
   * 阅读背景照片是 1–2MB 的 dataURL：localStorage 每字符按 2 字节计，
   * 900K 字符的 dataURL 就要吃掉约 1.8MB 配额，且 store.set 失败是静默的
   * （只返回 false），线上表现就是「点了没反应 / 选了照片不生效」。
   * 因此照片改走 IndexedDB（配额按磁盘空间给，无 5MB 限制），
   * 隐私模式或老 WebView 无 IDB 时自动降级回 localStorage。
   * ========================================================================== */

  const MEDIA_DB = 'tg_media';
  const MEDIA_DB_VERSION = 1;
  const MEDIA_STORE = 'kv';
  const PHOTO_KEY = 'bg_photo';

  /** 连接 Promise 缓存（同一页只开一次库）。 */
  let mediaDbPromise = null;

  /**
   * 打开媒体库；失败（隐私模式 / 无 IDB / 被阻塞）时 reject，调用方自行降级。
   * @returns {Promise<IDBDatabase>}
   */
  function mediaOpen() {
    if (mediaDbPromise) return mediaDbPromise;
    const opening = new Promise(function (resolve, reject) {
      let req = null;
      try {
        if (!window.indexedDB) throw new Error('no-idb');
        req = window.indexedDB.open(MEDIA_DB, MEDIA_DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = function () {
        // 建库/升级：只建一次 kv（keyPath = 'k'）
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(MEDIA_STORE)) {
            db.createObjectStore(MEDIA_STORE, { keyPath: 'k' });
          }
        } catch (err) {
          /* 建表失败交给 onerror */
        }
      };
      req.onerror = function () { reject(req.error || new Error('idb-open')); };
      req.onblocked = function () { reject(new Error('idb-blocked')); };
      req.onsuccess = function () {
        const db = req.result;
        // 版本变更（另一个标签页升级）后连接会被关闭：清缓存，下次重开
        db.onversionchange = function () {
          try { db.close(); } catch (err) { /* ignore */ }
          mediaDbPromise = null;
        };
        resolve(db);
      };
    }).catch(function (err) {
      // 打开失败不缓存失败态，允许下次重试
      mediaDbPromise = null;
      throw err;
    });
    mediaDbPromise = opening;
    return opening;
  }

  /**
   * 在媒体库里跑一次事务。
   * @param {string} mode readonly | readwrite
   * @param {(os:IDBObjectStore)=>IDBRequest} work 返回请求对象（结果在 oncomplete 时给出）
   * @returns {Promise<*>} 事务完成时 resolve 该请求的 result
   */
  function mediaTx(mode, work) {
    return mediaOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        let tx = null;
        try {
          tx = db.transaction(MEDIA_STORE, mode);
        } catch (err) {
          reject(err);
          return;
        }
        let result;
        tx.oncomplete = function () { resolve(result); };
        tx.onerror = function () { reject(tx.error || new Error('idb-tx')); };
        tx.onabort = function () { reject(tx.error || new Error('idb-abort')); };
        try {
          const req = work(tx.objectStore(MEDIA_STORE));
          if (req) req.onsuccess = function () { result = req.result; };
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  const media = {
    /**
     * 写入阅读背景照片。先 IndexedDB，失败再退 localStorage。
     * @param {string} dataUrl
     * @returns {Promise<boolean>} 两条路都失败时 resolve(false)，绝不 reject
     */
    setPhoto: function (dataUrl) {
      const value = String(dataUrl || '');
      if (!value) return Promise.resolve(false);
      return mediaTx('readwrite', function (os) {
        return os.put({ k: PHOTO_KEY, v: value });
      }).then(function () {
        // IDB 已写入：清掉老版本留在 localStorage 里的同一张照片，把配额还给离线缓存
        store.del(PHOTO_KEY);
        return true;
      }).catch(function () {
        return store.set(PHOTO_KEY, value);
      });
    },
    /**
     * 读阅读背景照片（IDB 优先，兼容老版本存在 localStorage 里的照片）。
     * @returns {Promise<string>} 没有时 resolve('')
     */
    getPhoto: function () {
      return mediaTx('readonly', function (os) {
        return os.get(PHOTO_KEY);
      }).then(function (row) {
        if (row && typeof row.v === 'string' && row.v) return row.v;
        const legacy = store.get(PHOTO_KEY, '');
        return typeof legacy === 'string' ? legacy : '';
      }).catch(function () {
        const legacy = store.get(PHOTO_KEY, '');
        return typeof legacy === 'string' ? legacy : '';
      });
    },
    /**
     * 删除阅读背景照片（两边都删，幂等）。
     * @returns {Promise<void>}
     */
    delPhoto: function () {
      const dropLocal = function () { store.del(PHOTO_KEY); };
      return mediaTx('readwrite', function (os) {
        return os.delete(PHOTO_KEY);
      }).then(dropLocal, dropLocal);
    }
  };

  TG.media = media;

  /* ==========================================================================
   * 3. 事件总线
   * ========================================================================== */

  const listeners = new Map();

  const bus = {
    on: function (event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
      return function off() {
        bus.off(event, fn);
      };
    },
    off: function (event, fn) {
      const list = listeners.get(event);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit: function (event, payload) {
      const list = listeners.get(event);
      if (!list) return;
      list.slice().forEach(function (fn) {
        try {
          fn(payload);
        } catch (err) {
          console.error('[TG.bus] ' + event, err);
        }
      });
    }
  };

  TG.bus = bus;

  /* ==========================================================================
   * 4. 唯一可变状态
   * ========================================================================== */

  const DATA = {
    boot: { type: 'skeleton', proxyOk: false, ttsOk: false, reason: '' },
    tab: 'discover',
    list: { filter: 'all', cat: null, sort: 'date', rendered: 0, feed: 'rec' },
    session: { ok: false, user: null },
    /** 消息未读数（本地角标；站点无标记已读端点，仅作展示，不回写） */
    messageUnread: 0,
    prefs: { fontScale: 1, theme: 'dark', bg: 'default', voice: 'zh-CN-XiaoxiaoNeural', rate: 1 },
    overlay: [],
    reader: { id: null, paraIdx: -1, scrollTop: 0 },
    mission: null,
    network: { online: true, proxy: true },
    /** 拓展功能包开关（T00）：默认关闭；仅开启时才显示 5 功能 + 搜索升级 */
    addon: { enabled: false },
    /** 灰度发布（TODOS T01）：设备标识；同安装内重启 / 清缓存稳定 */
    device: { id: '' },
    /** 灰度配置：cfg=null 即全关（3.4.6 基线）；at=最近一次成功拉取时间 */
    gray: { cfg: null, at: 0, source: 'none' },
    demo: null
  };

  const watchers = new Map();

  const state = {
    /**
     * 支持点路径读取：TG.state.get('prefs.theme')
     * @param {string} path
     */
    get: function (path) {
      const parts = String(path == null ? '' : path).split('.');
      let cur = DATA;
      for (let i = 0; i < parts.length; i += 1) {
        if (cur === null || cur === undefined) return undefined;
        cur = cur[parts[i]];
      }
      return cur;
    },
    /**
     * 顶层 key 级浅合并写入，返回实际变化的 key 列表。
     * @param {Object} patch
     * @returns {string[]}
     */
    set: function (patch) {
      const changed = [];
      Object.keys(patch || {}).forEach(function (key) {
        const prev = DATA[key];
        const next = patch[key];
        const mergeable = next && typeof next === 'object' && !Array.isArray(next) &&
          prev && typeof prev === 'object' && !Array.isArray(prev);
        DATA[key] = mergeable ? Object.assign({}, prev, next) : next;
        changed.push(key);
      });
      changed.forEach(function (key) {
        const list = watchers.get(key);
        if (!list) return;
        list.slice().forEach(function (fn) {
          try {
            fn(DATA[key], key);
          } catch (err) {
            console.error('[TG.state] ' + key, err);
          }
        });
      });
      if (changed.length) bus.emit('tg:state', changed);
      return changed;
    },
    /**
     * 订阅顶层 key 变化，返回取消函数。
     * @param {string} key
     * @param {Function} fn
     */
    sub: function (key, fn) {
      const list = watchers.get(key) || [];
      list.push(fn);
      watchers.set(key, list);
      return function unsubscribe() {
        const cur = watchers.get(key);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    /** 只读引用（禁止直接改，仅供读取嵌套对象）。 */
    raw: function () {
      return DATA;
    }
  };

  TG.state = state;

  /* ==========================================================================
   * 5. Toast
   * ========================================================================== */

  let toastTimer = 0;

  /**
   * 轻提示。全站唯一出口，避免多处弹层。
   * @param {string} msg 中文文案
   * @param {string} [kind] 'warn' | 'ok' | ''
   */
  function toast(msg, kind) {
    const el = document.getElementById('toast');
    const text = String(msg == null ? '' : msg);
    bus.emit('tg:toast', { msg: text, kind: kind || '' });
    if (!el) return;
    el.textContent = text;
    el.className = 'tg-toast is-open' + (kind ? ' tg-toast--' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = 'tg-toast';
    }, 2400);
  }

  TG.toast = toast;

  /* ==========================================================================
   * 6. 环境与能力
   * ========================================================================== */

  const env = {
    proxyOk: false,
    ttsOk: false,
    /** @type {{engine:'edge'|'system', voices:Array, maxChars:number, reason?:string}|null} */
    ttsCaps: null,
    /** 调试强制项：'' | 'offline' */
    force: '',
    online: function () {
      return env.force !== 'offline' && window.navigator.onLine !== false;
    },
    /** 写操作前置闸门：在线 + 代理可用 + 已登录。 */
    canWrite: function () {
      return env.online() && env.proxyOk && !!state.get('session').ok;
    },
    /**
     * 启动时一次性探测：代理存活 + 登录态 + TTS 能力。
     * 拿不到就降级，绝不阻塞首屏。
     */
    probe: function () {
      const jobs = [TG.api.status(), TG.api.ttsStatus()];
      const task = Promise.all(jobs).then(function (res) {
        const st = res[0] || { ok: false, status: 0, data: null, message: '本地服务不可用' };
        const tts = res[1] || { ok: false, status: 0, data: null, message: '' };
        const proxyOk = st.status !== 0;
        const loggedIn = !!(st.ok && st.data && st.data.ok);
        const user = (st.data && st.data.user) || null;
        const expiresAt = (st.data && st.data.expiresAt) || '';
        const body = tts.data || {};
        const edgeOk = !!(tts.ok && body.ok);
        // player.js 用 engine:'edge' 表示「走本地 TTS 代理」，而原生 /api/tts/status
        // 的 engine 字段表示当前真正合成者（local / cloud / none）。两者必须分开保存，
        // 否则音色面板会把本地单一音色的白名单误当成 12 个可用音色。
        const cloudConfig = body.ttsCloud || {};
        const statusFields = {
          engine: String(body.engine || (edgeOk ? 'edge' : 'none')),
          cloudAvailable: body.cloudAvailable === true,
          cloudConfigured: body.cloudConfigured === true || cloudConfig.configured === true,
          localAvailable: body.localAvailable === true
        };

        env.proxyOk = proxyOk;
        env.ttsOk = edgeOk;
        env.ttsCaps = edgeOk
          ? {
            engine: 'edge',
            ttsEngine: statusFields.engine,
            cloudAvailable: statusFields.cloudAvailable,
            cloudConfigured: statusFields.cloudConfigured,
            localAvailable: statusFields.localAvailable,
            statusFields: statusFields,
            voices: body.voices || [],
            maxChars: num(body.maxChars) || 600
          }
          : {
            engine: 'system',
            ttsEngine: statusFields.engine,
            cloudAvailable: statusFields.cloudAvailable,
            cloudConfigured: statusFields.cloudConfigured,
            localAvailable: statusFields.localAvailable,
            statusFields: statusFields,
            voices: [],
            maxChars: 0,
            reason: tts.status === 404 ? 'unsupported' : (body.reason || 'engine')
          };

        const patch = {
          boot: {
            type: proxyOk ? 'ready' : 'offline',
            proxyOk: proxyOk,
            ttsOk: edgeOk,
            reason: proxyOk ? '' : st.message
          },
          network: { online: env.online(), proxy: proxyOk }
        };
        if (!state.get('demo')) {
          patch.session = loggedIn
            ? { ok: true, user: user, expiresAt: expiresAt }
            : { ok: false, user: null, expiresAt: '' };
        }
        state.set(patch);
        bus.emit('tg:session', state.get('session'));
        bus.emit('tg:env', env.ttsCaps);
        return { proxyOk: proxyOk, ttsCaps: env.ttsCaps };
      });
      // 供「探测未完成就点播放」的模块等待（播放器据此决定 edge / system）
      env.probePromise = task;
      return task;
    }
  };

  TG.env = env;

  /* ==========================================================================
   * 7. 阅读偏好
   * ========================================================================== */

  const prefs = {
    /** 从 tg_ 键装载偏好（兼容 v1 的 85–130 整数字号）。 */
    load: function () {
      const rawFont = store.get('font', 100);
      const fontN = num(rawFont);
      const scale = fontN === null ? 1 : (fontN >= 10 ? fontN / 100 : fontN);
      const player = store.get('player', {}) || {};
      const loaded = {
        fontScale: clamp(Number(scale.toFixed(2)), 0.85, 1.3),
        theme: store.get('theme', 'dark') === 'light' ? 'light' : 'dark',
        bg: store.get('bg_mode', 'default') || 'default',
        voice: player.voice || 'zh-CN-XiaoxiaoNeural',
        rate: num(player.rate) || 1
      };
      state.set({ prefs: loaded });
      return loaded;
    },
    /** 把偏好落到 DOM（主题类 + 正文字号变量）。 */
    apply: function () {
      const p = state.get('prefs');
      const app = document.getElementById('app');
      if (app) {
        app.classList.toggle('light', p.theme === 'light');
        app.classList.toggle('dark', p.theme !== 'light');
      }
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', p.theme === 'light' ? '#F4F1EC' : '#0C0D0F');
      document.documentElement.style.setProperty('--reader-scale', String(p.fontScale));
    },
    /** 写回存储并应用。 */
    save: function (patch) {
      const next = Object.assign({}, state.get('prefs'), patch || {});
      state.set({ prefs: next });
      store.set('theme', next.theme);
      store.set('font', Math.round(next.fontScale * 100));
      store.set('bg_mode', next.bg);
      prefs.apply();
      bus.emit('tg:prefs', next);
      return next;
    }
  };

  TG.prefs = prefs;

  /**
   * 清掉本地登录态残留（cookie 是 HttpOnly，删不到；这里只清我们自己的痕迹）。
   * 会话过期时由 app.js 调用。
   */
  TG.session = {
    forget: function () {
      store.del('mission');
      store.del('votes');
      store.del('site_saved');
      state.set({ session: { ok: false, user: null, expiresAt: '' }, mission: null, missionAt: 0 });
      bus.emit('tg:session', state.get('session'));
    }
  };

  /* ==========================================================================
   * 8. 调试注入（真实 PWA 也需要的深链入口，仅影响本地状态）
   * ========================================================================== */

  const DEMO = {
    /** 完整可用的签到数据（signed:true 分支）。 */
    mission: function () {
      return {
        signed: true,
        days: 3,
        credit: 1280,
        money: 12,
        taskPct: 50,
        known: { credit: true, days: true, money: true, task: true },
        sources: { credit: 'my_credit', days: 'tk.days' },
        fetchedAt: nowISO(),
        stale: false,
        expired: false,
        date: today()
      };
    },
    /** 诚实降级分支：站点未提供任何数字（全部显示 —，不画 7 日格）。 */
    'mission-unknown': function () {
      return {
        signed: null,
        days: null,
        credit: null,
        money: null,
        taskPct: null,
        known: { credit: false, days: false, money: false, task: false },
        sources: {},
        fetchedAt: nowISO(),
        stale: false,
        expired: false,
        date: today()
      };
    },
    /** 已登录 + 30 天有效期（登录记忆文案走查用）。 */
    session: function () {
      const until = new Date(Date.now() + 30 * 86400 * 1000);
      const pad = function (n) {
        return n < 10 ? '0' + n : String(n);
      };
      return {
        ok: true,
        user: demoUser,
        expiresAt: until.getFullYear() + '-' + pad(until.getMonth() + 1) + '-' + pad(until.getDate()) +
          'T' + pad(until.getHours()) + ':' + pad(until.getMinutes()) + ':00'
      };
    },
    /** 离线缓存分支：保留旧值 + stale。 */
    offline: function () {
      const vm = DEMO.mission();
      vm.fetchedAt = new Date(Date.now() - 42 * 60 * 1000).toISOString();
      vm.stale = true;
      vm.signed = null;
      return vm;
    }
  };

  const demoUser = { id: 'demo', name: '夜行客', email: '', avatar: '' };

  const demo = {
    /** 支持的注入名。 */
    names: ['mission', 'mission-unknown', 'offline', 'session'],
    /**
     * 把某形态的假数据注入 state（仅供截图/自测）。
     * @param {string} name
     * @returns {boolean} 是否命中
     */
    apply: function (name) {
      const key = String(name || '');
      if (demo.names.indexOf(key) < 0) return false;
      if (key === 'session') {
        state.set({ demo: key, session: DEMO.session() });
        return true;
      }
      const vm = DEMO[key]();
      state.set({
        demo: key,
        session: { ok: true, user: demoUser },
        mission: vm
      });
      if (key === 'offline') {
        env.force = 'offline';
        state.set({ network: { online: false, proxy: env.proxyOk } });
      }
      store.set('mission', vm);
      return true;
    }
  };

  TG.demo = demo;

  /* ==========================================================================
   * 8b. 拓展功能包开关（T00 · 全站唯一门控读口）
   *
   * 设计：docs/FEATURES1-ADDON-DESIGN-2026-12-15.md
   * 默认关闭 = 3.3.9 原样；所有新功能入口与请求都先过 TG.addon.on()。
   * 持久化走 TG.store（实际键 tg_addon_enabled），失败只在内存中生效并
   * toast 告知，绝不因为隐私模式 / 配额超限而崩溃。
   * ========================================================================== */
  const ADDON_KEY = 'addon_enabled';

  /** QA 深链 ?addon=1：仅本次内存强开，不写盘、不影响默认态。 */
  function addonDebugForce() {
    try {
      if (typeof URLSearchParams !== 'function' || !window.location) return false;
      return new URLSearchParams(window.location.search).get('addon') === '1';
    } catch (err) {
      return false;
    }
  }

  const addon = {
    /** 启动装载：store → state；老用户无键 / 读失败一律默认 false。 */
    load: function () {
      const stored = store.get(ADDON_KEY, false);
      const enabled = stored === true || addonDebugForce();
      state.set({ addon: { enabled: enabled } });
      return enabled;
    },
    /** 全站唯一门控读口：只有严格 true 才算开启。 */
    on: function () {
      return state.get('addon.enabled') === true;
    },
    /**
     * 写入并即时生效；落盘失败时内存态照常生效并给出可见提示。
     * @param {boolean} enabled
     * @param {{silent?:boolean}} [opts] silent=true 时不弹 toast（装载用）
     * @returns {boolean} 是否成功落盘
     */
    set: function (enabled, opts) {
      const next = !!enabled;
      const persisted = store.set(ADDON_KEY, next);
      state.set({ addon: { enabled: next } });
      bus.emit('tg:addon', { enabled: next, persisted: persisted });
      if (!(opts && opts.silent)) {
        if (!persisted) TG.toast('设置未能保存，本次开启重启后可能失效', 'warn');
        else TG.toast(next ? '拓展功能已开启' : '拓展功能已关闭，界面已恢复简约版');
      }
      return persisted;
    },
    /** 取反切换。 */
    toggle: function () {
      return addon.set(!addon.on());
    }
  };

  TG.addon = addon;

  /* ==========================================================================
   * 8c. 灰度发布底座（TODOS T01）
   *
   * 设计：docs/TODOS-DESIGN-2026-12-16.md §1.1 / §1.2 / §1.6
   * deviceId 落 localStorage(tg_device_id)；配置由本地代理从 COS features.json
   * 同源转发（/api/app/features），判定全部在 JS；与 TG.addon 叠加成 TG.gate。
   * 任一环节失败一律 cfg=null（全关），绝不抛错、不阻断启动、不弹 toast。
   * ========================================================================== */

  const DEVICE_KEY = 'device_id';
  const GRAY_CFG_KEY = 'gray_config';
  const GRAY_CACHE_MAX_AGE = 30 * 60 * 1000;

  /** UUID v4：优先原生 crypto.randomUUID，老 WebView 用 Math.random 兜底。 */
  function generateUuidV4() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (err) { /* 落到下方兜底 */ }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (ch) {
      const r = Math.floor(Math.random() * 16);
      const v = ch === 'x' ? r : ((r & 0x3) | 0x8);
      return v.toString(16);
    });
  }

  let deviceMem = '';

  const device = {
    /**
     * 同页内存缓存 → localStorage → 新生成并落盘。
     * 隐私模式 / 配额超限写盘失败时仍返回本次内存值，绝不抛错阻断启动。
     * @returns {string}
     */
    id: function () {
      if (deviceMem) return deviceMem;
      let value = '';
      try {
        const stored = store.get(DEVICE_KEY, '');
        if (typeof stored === 'string' && /^[0-9a-f-]{8,}$/i.test(stored)) value = stored;
      } catch (err) { /* ignore */ }
      if (!value) {
        value = generateUuidV4();
        try { store.set(DEVICE_KEY, value); } catch (err) { /* 内存态兜底 */ }
      }
      deviceMem = value;
      state.set({ device: { id: value } });
      return value;
    },
    /** 仅清内存（诊断用，不写盘、不改变 localStorage）。 */
    resetForDebug: function () {
      deviceMem = '';
      state.set({ device: { id: '' } });
    },
    generateUuid: generateUuidV4
  };

  TG.device = device;

  function grayMeta(name, fallback) {
    try {
      const el = document.querySelector('meta[name="' + name + '"]');
      const value = el ? String(el.getAttribute('content') || '').trim() : '';
      return value || fallback;
    } catch (err) {
      return fallback;
    }
  }

  /** 判定上下文：deviceId（localStorage）+ 版本（index.html meta）。 */
  function grayContext() {
    const code = num(grayMeta('tg-app-version-code', '0'));
    return {
      deviceId: device.id(),
      versionCode: code === null ? 0 : code,
      version: grayMeta('tg-app-version', '')
    };
  }

  /**
   * R-G13 调试强开：?gray=1（当前唯一灰度功能 grayLab）或 ?grayFeature=<name>。
   * 仅内存生效、不写盘；作为 eval 的最后一级 OR，配置拉取失败时也能验功能。
   */
  function grayDebugForce(name) {
    try {
      if (typeof URLSearchParams !== 'function' || !window.location) return false;
      const q = new URLSearchParams(window.location.search);
      if (q.get('gray') === '1') return name === 'grayLab' || !name;
      return q.get('grayFeature') === String(name || '');
    } catch (err) {
      return false;
    }
  }

  /** 数值闭区间；缺一端表示该端无界，两端都缺视为规则不存在。 */
  function numberInRange(value, range) {
    if (!range || typeof range !== 'object' || Array.isArray(range)) return false;
    const v = num(value);
    if (v === null) return false;
    const min = num(range.min);
    const max = num(range.max);
    if (min === null && max === null) return false;
    if (min !== null && v < min) return false;
    if (max !== null && v > max) return false;
    return true;
  }

  function semverParts(value) {
    return String(value || '').split('.').map(function (part) {
      const n = num(String(part).replace(/\D/g, ''));
      return n === null ? 0 : n;
    });
  }

  function semverCompare(a, b) {
    const x = semverParts(a);
    const y = semverParts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  }

  /** 语义版本闭区间（备用维度，P0 以 versionCodeRange 为准）。 */
  function semverInRange(version, range) {
    if (!range || typeof range !== 'object' || Array.isArray(range)) return false;
    const v = String(version || '');
    if (!v) return false;
    const hasMin = range.min !== undefined && range.min !== null && range.min !== '';
    const hasMax = range.max !== undefined && range.max !== null && range.max !== '';
    if (!hasMin && !hasMax) return false;
    if (hasMin && semverCompare(v, range.min) < 0) return false;
    if (hasMax && semverCompare(v, range.max) > 0) return false;
    return true;
  }

  function normalizeRange(raw, numeric) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    if (numeric) {
      const min = num(raw.min);
      const max = num(raw.max);
      if (min !== null) out.min = min;
      if (max !== null) out.max = max;
    } else {
      if (raw.min !== undefined && raw.min !== null && raw.min !== '') out.min = String(raw.min);
      if (raw.max !== undefined && raw.max !== null && raw.max !== '') out.max = String(raw.max);
    }
    return Object.keys(out).length ? out : null;
  }

  /** defensive 解析：缺失 / 类型错一律视为不存在，schema!==1 整份无效。 */
  function normalizeGrayCfg(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.schema !== 1) return null;
    const cfg = {
      schema: 1,
      updatedAt: String(raw.updatedAt || ''),
      enabled: raw.enabled === true,
      globalDefault: typeof raw.globalDefault === 'boolean' ? raw.globalDefault : false,
      features: {}
    };
    const src = (raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features))
      ? raw.features : {};
    Object.keys(src).forEach(function (name) {
      const rule = src[name];
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return;
      cfg.features[name] = {
        enabled: rule.enabled === true,
        deviceWhitelist: Array.isArray(rule.deviceWhitelist) ? rule.deviceWhitelist.map(String) : [],
        deviceBlacklist: Array.isArray(rule.deviceBlacklist) ? rule.deviceBlacklist.map(String) : [],
        versionCodeRange: normalizeRange(rule.versionCodeRange, true),
        versionRange: normalizeRange(rule.versionRange, false),
        requiresAddon: rule.requiresAddon === true,
        default: typeof rule.default === 'boolean' ? rule.default : null
      };
    });
    return cfg;
  }

  /**
   * 纯函数判定引擎（便于单测）：黑名单优先；deviceHit || versionHit；
   * 都未命中时 feature.default > globalDefault > false；debug 为最后一级 OR。
   * @param {Object} cfg 已 normalize 的配置
   * @param {{deviceId:string,versionCode:number,version:string,debug?:boolean}} ctx
   * @param {string} name 功能名
   * @returns {boolean}
   */
  function grayEval(cfg, ctx, name) {
    const c = ctx || {};
    // 调试强开放最前：配置拉取失败 / schema 不符时 QA 仍能验功能（仅内存）。
    if (c.debug === true) return true;
    if (!cfg || cfg.schema !== 1 || cfg.enabled !== true) return false;
    const features = cfg.features;
    if (!features || typeof features !== 'object' || Array.isArray(features)) return false;
    const rule = features[name];
    if (!rule || typeof rule !== 'object' || rule.enabled !== true) return false;
    const deviceId = String(c.deviceId || '');
    const blacklist = Array.isArray(rule.deviceBlacklist) ? rule.deviceBlacklist : [];
    if (deviceId && blacklist.some(function (d) { return String(d) === deviceId; })) return false;
    const whitelist = Array.isArray(rule.deviceWhitelist) ? rule.deviceWhitelist : [];
    const deviceHit = !!deviceId && whitelist.some(function (d) { return String(d) === deviceId; });
    const versionHit = numberInRange(c.versionCode, rule.versionCodeRange) ||
      semverInRange(c.version, rule.versionRange);
    if (deviceHit || versionHit) return true;
    if (typeof rule.default === 'boolean') return rule.default;
    if (typeof cfg.globalDefault === 'boolean') return cfg.globalDefault;
    return false;
  }

  /** 网络失败 / 配置缺失 / JSON 损坏：用 30min 内上次好值，否则全关。 */
  function grayFallback() {
    let cached = null;
    try { cached = store.get(GRAY_CFG_KEY, null); } catch (err) { /* ignore */ }
    if (cached && cached.cfg && typeof cached.at === 'number' &&
        Date.now() - cached.at <= GRAY_CACHE_MAX_AGE) {
      const cfg = normalizeGrayCfg(cached.cfg);
      if (cfg) {
        state.set({ gray: { cfg: cfg, at: cached.at, source: 'cache' } });
        bus.emit('tg:gray', { source: 'cache' });
        return;
      }
    }
    state.set({ gray: { cfg: null, at: 0, source: 'none' } });
    bus.emit('tg:gray', { source: 'none' });
  }

  const gray = {
    /**
     * 拉取配置（不阻塞渲染，永不 reject）。代理软失败时 data:null → 全关。
     * @returns {Promise<void>}
     */
    load: function () {
      if (!TG.api || typeof TG.api.get !== 'function') {
        grayFallback();
        return Promise.resolve();
      }
      return TG.api.get('/api/app/features').then(function (env) {
        const body = env && env.ok ? env.data : null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          grayFallback();
          return;
        }
        // 代理信封 {ok,data:cfg,source} → env.data 是整包；裸 cfg 也兼容。
        const raw = Object.prototype.hasOwnProperty.call(body, 'data') ? body.data : body;
        const cfg = normalizeGrayCfg(raw);
        if (!cfg) {
          grayFallback();
          return;
        }
        const at = Date.now();
        const source = String(body.source || 'remote');
        state.set({ gray: { cfg: cfg, at: at, source: source } });
        try { store.set(GRAY_CFG_KEY, { cfg: cfg, at: at }); } catch (err) { /* 隐私模式忽略 */ }
        bus.emit('tg:gray', { source: source, at: at });
      }).catch(grayFallback);
    },
    /** 唯一发布层读口；含调试强开，失败即 false。 */
    isOn: function (name) {
      const key = String(name || '');
      if (!key) return false;
      const cfg = state.get('gray.cfg') || null;
      const ctx = grayContext();
      ctx.debug = grayDebugForce(key);
      return grayEval(cfg, ctx, key) === true;
    },
    eval: grayEval,
    debugOverride: grayDebugForce,
    /** 取归一化规则（供 TG.gate 读 requiresAddon）。 */
    ruleOf: function (name) {
      const cfg = state.get('gray.cfg') || null;
      const rule = cfg && cfg.features ? cfg.features[name] : null;
      return rule && typeof rule === 'object' ? rule : null;
    },
    /** 诊断观测快照（无凭证）：deviceId / 版本 / 各 flag / 配置来源。 */
    snapshot: function () {
      const cfg = state.get('gray.cfg') || null;
      const ctx = grayContext();
      const flags = {};
      if (cfg && cfg.features && typeof cfg.features === 'object') {
        Object.keys(cfg.features).forEach(function (name) {
          flags[name] = gray.isOn(name);
        });
      }
      return {
        deviceId: ctx.deviceId,
        version: ctx.version,
        versionCode: ctx.versionCode,
        flags: flags,
        source: String(state.get('gray.source') || 'none'),
        fetchedAt: Number(state.get('gray.at')) || 0
      };
    }
  };

  TG.gray = gray;

  /** 灰度门控路由（与 app.js ROUTES 对齐）；routeFlag 把路由名映射到功能名。 */
  const GRAY_GATED_ROUTES = ['grayLab'];

  const gate = {
    GATED_ROUTES: GRAY_GATED_ROUTES,
    routeFlag: function (route) {
      return GRAY_GATED_ROUTES.indexOf(route) >= 0 ? String(route) : '';
    },
    /**
     * AC-G10 口径：可见 = 灰度发布命中 && (!requiresAddon || addon 勾选)。
     * TG.addon.on() 语义完全不改，仅在此读取，关闭态与 3.3.9 一致。
     */
    on: function (name) {
      const key = String(name || '');
      if (!gray.isOn(key)) return false;
      const rule = gray.ruleOf(key);
      const requiresAddon = !!(rule && rule.requiresAddon === true);
      return !requiresAddon || (TG.addon && typeof TG.addon.on === 'function' && TG.addon.on() === true);
    }
  };

  TG.gate = gate;

  /* ==========================================================================
   * 9. 启动完整性校验
   * ========================================================================== */

  TG.boot = {
    /** 必须存在的模块（脚本顺序错会在这里暴露，而不是白屏）。 */
    required: ['api', 'data', 'ui', 'views', 'profile', 'overlays', 'reader', 'player', 'social', 'circle', 'splash'],
    /**
     * @returns {string[]} 缺失模块名
     */
    missing: function () {
      return TG.boot.required.filter(function (name) {
        return !TG[name];
      });
    }
  };

  /* ==========================================================================
   * 10. 原生返回键 / 全面屏手势入口（bug8 修复）
   *
   * MainActivity 的 OnBackPressedCallback 通过 evaluateJavascript 调用本函数，
   * 按返回的【字符串】决定本次返回是否已被前端消费：
   *   'true'  —— 已关闭一层覆盖层（阅读页 / 评论 / 面板 / 搜索 / 发帖等），原生不退出；
   *   'false' —— 已到根（overlay 栈为空），交由原生执行「两次短间隔返回才退出」。
   *
   * 覆盖层判定统一以 TG.state.overlay 为准：全站所有页面层（含动态全屏的 post
   * 编辑器）都经 TG.ui.stack.push 入栈；post 层的 DOM 由 post.js 监听 tg:layer
   * 事件自行拆除。tab 切换（发现 / 书库 / 我的）不是「层」，不纳入回退。
   *
   * 注意：core.js 先于 ui.js 加载，故此处只定义函数、延迟到调用时再访问 TG.ui，
   * 不在定义阶段引用 TG.ui.stack。
   * ========================================================================== */
  TG.onBackRequest = function () {
    try {
      var overlays = TG.state.get('overlay');
      if (overlays && overlays.length > 0 && TG.ui && TG.ui.stack) {
        TG.ui.stack.pop();
        return 'true';
      }
    } catch (err) {
      /* 前端异常时交回原生走退出逻辑，避免返回键彻底失效 */
    }
    // v4.2：compose 是屏幕不是层，返回键先退回进入前的 Tab，绝不直接退出 App
    try {
      if (TG.state.get('tab') === 'compose' && TG.app && typeof TG.app.go === 'function') {
        TG.app.go(TG.state.get('composeReturn') || 'circle');
        return 'true';
      }
    } catch (err) {
      /* 同上：异常时交回原生 */
    }
    return 'false';
  };

  /* ==========================================================================
   * 11. QQ 网页授权回调（MainActivity 读到站点 b2_token 后注入）
   *
   * 与返回键入口同理：core.js 先于 api.js / overlays.js 加载，
   * 这里只定义函数，调用时才访问 TG.api / TG.overlays / TG.ui。
   * 收尾严格对齐 overlays.js 的 onSubmitAuth（同一 state 结构 / tg:session / toast）。
   * ========================================================================== */
  TG.onQqLoginToken = function (token) {
    const value = String(token || '');
    if (!value) {
      TG.toast('QQ 登录未取得凭证，请重试', 'warn');
      return Promise.resolve(envelope(false, 0, null, 'QQ 登录未取得凭证，请重试', 'param'));
    }
    if (!TG.api || typeof TG.api.loginWithToken !== 'function') {
      TG.toast('当前版本不支持 QQ 登录', 'warn');
      return Promise.resolve(envelope(false, 404, null, '当前版本不支持 QQ 登录', 'unsupported'));
    }
    return TG.api.loginWithToken(value).then(function (env) {
      if (!env || !env.ok) {
        TG.toast((env && env.message) || 'QQ 登录失败，请重试', 'warn');
        return env || envelope(false, 0, null, 'QQ 登录失败，请重试', 'network');
      }
      const payload = env.data || {};
      // 与 onSubmitAuth 415-424 完全同形；只关 auth 层，避免误关其它覆盖层。
      state.set({
        session: {
          ok: true,
          user: payload.user || null,
          expiresAt: payload.expiresAt || ''
        }
      });
      bus.emit('tg:session', state.get('session'));
      if (TG.ui && TG.ui.stack && TG.ui.stack.top() && TG.ui.stack.top().name === 'auth') {
        TG.ui.stack.pop();
      }
      TG.toast('登录成功');
      // 消费 openAuth({replay}) 传入的待重放动作（密码登录同样有这一步）
      if (TG.overlays && TG.overlays.auth && typeof TG.overlays.auth.consumeReplay === 'function') {
        TG.overlays.auth.consumeReplay();
      }
      return env;
    }).catch(function () {
      TG.toast('QQ 登录失败，请重试', 'warn');
      return envelope(false, 0, null, 'QQ 登录失败，请重试', 'network');
    });
  };
})(window.TG = window.TG || {});
