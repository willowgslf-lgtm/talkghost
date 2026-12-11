/**
 * player.js — 朗读播放器：全屏面板（层 50）+ 迷你条（层 10）。
 *
 * 分层：
 *   1. 切段（240 字子块共用 paraIndex，上限 400）
 *   2. Engine 抽象（edge = /api/tts 音频；system = SpeechSynthesis）
 *   3. 三层缓存（内存 LRU40 → CacheStorage `tg-tts-v1` → 服务端磁盘）
 *   4. 状态机 + 定时 + MediaSession
 *   5. 迷你条 / 全屏面板渲染（纯 DOM，data-action 委托）
 *
 * 对外接口（其余模块唯一入口）：
 *   TG.player.open(id, {autoplay, segIndex})
 *   TG.player.play() / pause() / toggle()
 *   TG.player.next() / prev()
 *   TG.player.seekRatio(ratio)
 *   TG.player.setVoice(id) / setRate(rate) / setTimer(kind, minutes)
 *   TG.player.close()
 *   TG.player.state() / isOpen() / current()
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  /* ==========================================================================
   * 0. 常量
   * ========================================================================== */

  const SEG_MAX_CHARS = 240;
  const SEG_LIMIT = 400;
  const CACHE_MAX = 40;
  const CACHE_NAME = 'tg-tts-v1';
  const CACHE_ROUTE = '/tg-tts/';
  const CACHE_MAX_AGE = 7 * 864e5;
  const RATES = [0.75, 1, 1.25, 1.5, 1.75];
  const SYSTEM_RATE = { 0.75: 0.85, 1: 1, 1.25: 1.15, 1.5: 1.3, 1.75: 1.45 };
  const CHARS_PER_SEC = 5.5;
  const PREFETCH_AT = 0.3;
  const PREFETCH_MAX = 2;
  const FAIL_LIMIT = 2;
  const TICK_MS = 250;
  const MINI_H = '56px';
  const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';

  const TIMER_OPTS = [
    { kind: 'off', minutes: 0, label: '关闭定时' },
    { kind: 'min', minutes: 15, label: '15 分钟' },
    { kind: 'min', minutes: 30, label: '30 分钟' },
    { kind: 'min', minutes: 60, label: '60 分钟' },
    { kind: 'seg', minutes: 0, label: '本段结束后' }
  ];

  // 3.1.4：音色主数据源是网关 GET /voices（经 Kotlin /api/tts/status 的 caps.voices 透传）。
  // 这份内置表只作兜底：云端已就绪但音色目录尚未拉到时，仍能看到 20+ 个真实 edge-tts 音色。
  // 离线 sherpa-onnx 引擎已从 APK 移除，未配置云端服务时音色面板明确提示，不静默降级。
  const FALLBACK_VOICES = [
    // 女声（微软 Edge 免费接口真实提供的基础音色）
    { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', gender: '女', tags: ['普通话', '女声'] },
    { id: 'zh-CN-XiaoyiNeural', name: '晓伊', gender: '女', tags: ['普通话', '女声'] },
    { id: 'zh-HK-HiuMaanNeural', name: '晓曼', gender: '女', tags: ['粤语', '香港', '女声'] },
    { id: 'zh-HK-HiuGaaiNeural', name: '晓佳', gender: '女', tags: ['粤语', '香港', '女声'] },
    { id: 'zh-TW-HsiaoChenNeural', name: '晓臻', gender: '女', tags: ['台湾', '女声'] },
    { id: 'zh-TW-HsiaoYuNeural', name: '晓雨', gender: '女', tags: ['台湾', '女声'] },
    // 普通话 · 男声
    { id: 'zh-CN-YunjianNeural', name: '云间', gender: '男', tags: ['普通话', '男声'] },
    { id: 'zh-CN-YunxiNeural', name: '云希', gender: '男', tags: ['普通话', '男声'] },
    { id: 'zh-CN-YunxiaNeural', name: '云夏', gender: '男', tags: ['普通话', '男声'] },
    { id: 'zh-CN-YunyangNeural', name: '云扬', gender: '男', tags: ['普通话', '男声'] },
    { id: 'zh-HK-WanLungNeural', name: '云龙', gender: '男', tags: ['粤语', '香港', '男声'] },
    { id: 'zh-TW-YunJheNeural', name: '云哲', gender: '男', tags: ['台湾', '男声'] },
    // 方言
    { id: 'zh-CN-liaoning-XiaobeiNeural', name: '小北', gender: '女', tags: ['方言', '辽宁话', '女声'] },
    { id: 'zh-CN-shaanxi-XiaoniNeural', name: '小妮', gender: '女', tags: ['方言', '陕西话', '女声'] },
    // 演绎变体（网关用 pitch/rate 实现，标签明确标注「变体」）
    { id: 'zh-CN-XiaoxiaoNeural::gentle', name: '晓晓 · 温柔', gender: '女', tags: ['变体', '温柔', '普通话', '女声'] },
    { id: 'zh-CN-XiaoxiaoNeural::lively', name: '晓晓 · 活力', gender: '女', tags: ['变体', '活力', '普通话', '女声'] },
    { id: 'zh-CN-XiaoyiNeural::sweet', name: '晓伊 · 甜美', gender: '女', tags: ['变体', '甜美', '普通话', '女声'] },
    { id: 'zh-CN-YunxiNeural::steady', name: '云希 · 沉稳', gender: '男', tags: ['变体', '沉稳', '普通话', '男声'] },
    { id: 'zh-CN-YunjianNeural::deep', name: '云间 · 磁性', gender: '男', tags: ['变体', '磁性', '普通话', '男声'] },
    { id: 'zh-CN-YunyangNeural::news', name: '云扬 · 播报', gender: '男', tags: ['变体', '播报', '普通话', '男声'] },
    { id: 'zh-HK-HiuMaanNeural::slow', name: '晓曼 · 慢速粤语', gender: '女', tags: ['变体', '慢速', '粤语', '香港', '女声'] },
    { id: 'zh-TW-HsiaoChenNeural::soft', name: '晓臻 · 轻柔', gender: '女', tags: ['变体', '轻柔', '台湾', '女声'] },
    { id: 'zh-CN-liaoning-XiaobeiNeural::slow', name: '小北 · 慢速东北话', gender: '女', tags: ['变体', '慢速', '方言', '辽宁话', '女声'] },
    { id: 'zh-CN-shaanxi-XiaoniNeural::soft', name: '小妮 · 轻柔陕西话', gender: '女', tags: ['变体', '轻柔', '方言', '陕西话', '女声'] }
  ];

  /** 本地 sherpa-onnx 兜底音色 id（与 Android AndroidTtsEngine.LOCAL_VOICE_ID 一致）。 */
  const LOCAL_VOICE_ID = 'xiaowen_offline';

  const CLOUD_UNCONFIGURED_HINT =
    '云端音色未启用。小米 MiMo 可免部署直连：在下方粘贴 API Key 保存即可启用 9 个云端音色；' +
    'Key 只保存在本机，不随安装包发布。';

  /** 3.0.9：面向用户的朗读提示，只在主动点朗读/播放时出现，不假装系统语音可用。 */
  const CLOUD_READ_HINT =
    '朗读需要云端语音服务。请在播放器「音色」面板粘贴小米 MiMo API Key 保存即可启用；也可等离线语音包下载完成后离线朗读。';

  /** 当前已用离线音色朗读时，绝不能再说「请切换到晓文（离线）」。 */
  const OFFLINE_IN_USE_HINT = '云端语音暂不可用，正在使用离线朗读。';

  /* ==========================================================================
   * 1. 状态
   * ========================================================================== */

  const P = {
    state: 'closed',           // closed|idle|preparing|playing|paused|seeking|ended|error
    article: null,
    articleId: null,
    segs: [],
    charsBefore: [],
    totalChars: 0,
    segIndex: 0,
    paraIdx: -1,
    voice: DEFAULT_VOICE,
    rate: 1,
    engine: 'edge',
    timer: { kind: 'off', remain: 0, minutes: 0 },
    tickTimer: 0,
    cache: new Map(),          // key → {url, bytes, at}
    inflight: new Map(),       // key → Promise
    fail: {},                  // key → 连续失败次数
    token: 0,                  // 加载代次，防止过期回调覆盖
    speaker: null,
    pendingSeek: null,
    systemWarned: false,
    engineUnavailable: false
  };

  let panelOpen = false;
  let grabbing = false;
  let dragRatio = null;
  let refs = {};

  /* ==========================================================================
   * 2. 小工具
   * ========================================================================== */

  /** 秒 → "02:41"（非有限值给占位）。 */
  function fmtTime(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n < 0) return '--:--';
    const total = Math.round(n);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return U.pad2(m) + ':' + U.pad2(s);
  }

  /** 字符数（trim 后计入，用于字数比例与估时）。 */
  function charCount(text) {
    return String(text == null ? '' : text).trim().length;
  }

  /** 单段预估时长（秒）：中文 ≈5.5 字/秒，语速按倍率修正。 */
  function estDur(seg) {
    if (!seg) return 0;
    return Math.max(0.6, seg.chars / CHARS_PER_SEC / (P.rate || 1));
  }

  /** 段真实时长（已加载则用真实值）。 */
  function segDur(seg) {
    const d = seg && Number(seg.dur);
    return Number.isFinite(d) && d > 0 ? d : estDur(seg);
  }

  /** FNV-1a 兜底哈希（无 crypto.subtle 时使用，长度稳定即可）。 */
  function shortHash(raw) {
    let h = 0x811c9dc5;
    for (let i = 0; i < raw.length; i += 1) {
      h ^= raw.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return 'x' + h.toString(16) + raw.length.toString(16);
  }

  /** sha1(voice|rate|text) → hex（与服务端 X-TTS-Key 完全一致）。 */
  function hashKey(voice, rate, text) {
    const raw = String(voice) + '|' + Number(rate).toFixed(2) + '|' + String(text);
    const subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof window.TextEncoder !== 'function') {
      return Promise.resolve(shortHash(raw));
    }
    let bytes;
    try {
      bytes = new window.TextEncoder().encode(raw);
    } catch (err) {
      return Promise.resolve(shortHash(raw));
    }
    return subtle.digest('SHA-1', bytes).then(function (buf) {
      const view = new Uint8Array(buf);
      let hex = '';
      for (let i = 0; i < view.length; i += 1) {
        hex += (view[i] < 16 ? '0' : '') + view[i].toString(16);
      }
      return hex;
    }).catch(function () {
      return shortHash(raw);
    });
  }

  /* ==========================================================================
   * 3. 切段
   * ========================================================================== */

  const SENTENCE_RE = /[^。！？…；」』!?;]+[。！？…；」』!?;]*/g;

  /** 长段切到 ≤SEG_MAX_CHARS 的子块（按句读切，保留标点）。 */
  function splitLong(text, limit) {
    const src = String(text || '');
    if (src.length <= limit) return [src];
    const pieces = src.match(SENTENCE_RE) || [];
    const out = [];
    let cur = '';
    pieces.forEach(function (piece) {
      const part = piece.trim();
      if (!part) return;
      if (!cur) {
        cur = part;
        return;
      }
      if (cur.length + part.length <= limit) {
        cur += part;
        return;
      }
      out.push(cur);
      cur = part;
      // 单句本身超长：按硬上限切
      while (cur.length > limit) {
        out.push(cur.slice(0, limit));
        cur = cur.slice(limit);
      }
    });
    if (cur) out.push(cur);
    return out.length ? out : [src.slice(0, limit)];
  }

  /**
   * 由文章段落建段。
   * @param {Object} article
   * @returns {{segs:Array, truncated:boolean}}
   */
  function buildSegs(article) {
    const paragraphs = Array.isArray(article && article.paragraphs) ? article.paragraphs : [];
    const segs = [];
    let truncated = false;
    for (let i = 0; i < paragraphs.length; i += 1) {
      const body = String(paragraphs[i] == null ? '' : paragraphs[i]).trim();
      if (!body) continue;
      if (segs.length >= SEG_LIMIT) {
        truncated = true;
        break;
      }
      const blocks = splitLong(body, SEG_MAX_CHARS);
      for (let j = 0; j < blocks.length; j += 1) {
        if (segs.length >= SEG_LIMIT) {
          truncated = true;
          break;
        }
        const text = blocks[j].trim();
        if (!text) continue;
        segs.push({
          i: segs.length,
          paraIndex: i,
          text: text,
          chars: charCount(text),
          dur: null
        });
      }
      if (truncated) break;
    }
    return { segs: segs, truncated: truncated };
  }

  /** 重算 charsBefore / totalChars（切段或语速变化后调用）。 */
  function reindex() {
    P.charsBefore = [];
    P.totalChars = 0;
    for (let i = 0; i < P.segs.length; i += 1) {
      P.charsBefore.push(P.totalChars);
      P.totalChars += P.segs[i].chars;
    }
  }

  /* ==========================================================================
   * 4. 缓存（内存 / CacheStorage / 服务端）
   * ========================================================================== */

  function memGet(key) {
    const hit = P.cache.get(key);
    if (!hit) return null;
    P.cache.delete(key);
    P.cache.set(key, hit); // LRU 命中提升
    return hit;
  }

  function memPut(key, url, bytes) {
    P.cache.set(key, { url: url, bytes: bytes, at: Date.now() });
    while (P.cache.size > CACHE_MAX) {
      const oldestKey = P.cache.keys().next().value;
      const item = P.cache.get(oldestKey);
      P.cache.delete(oldestKey);
      if (item && typeof item.url === 'string' && item.url.indexOf('blob:') === 0) {
        try {
          URL.revokeObjectURL(item.url);
        } catch (err) {
          /* ignore */
        }
      }
    }
  }

  /** 打开 CacheStorage（不可用/抛错时返回 null，D18 无感知降级）。 */
  function cacheOpen() {
    if (typeof window.caches === 'undefined' || !window.caches.open) {
      return Promise.resolve(null);
    }
    return window.caches.open(CACHE_NAME).catch(function () {
      return null;
    });
  }

  function cacheGet(key) {
    return cacheOpen().then(function (cache) {
      if (!cache) return null;
      return cache.match(CACHE_ROUTE + key).then(function (res) {
        return res ? res.blob() : null;
      }).catch(function () {
        return null;
      });
    });
  }

  function cachePut(key, blob) {
    if (!blob || !blob.size) return Promise.resolve();
    return cacheOpen().then(function (cache) {
      if (!cache) return null;
      return cache.put(
        CACHE_ROUTE + key,
        new Response(blob, {
          headers: {
            'Content-Type': 'audio/mpeg',
            'X-TTS-At': String(Date.now())
          }
        })
      ).catch(function () {
        return null;
      });
    });
  }

  /** 删除超过 7 天的 CacheStorage 音频条目（惰性清理，不阻塞播放）。 */
  function cacheSweep() {
    cacheOpen().then(function (cache) {
      if (!cache || !cache.keys) return null;
      const now = Date.now();
      return cache.keys().then(function (requests) {
        requests.forEach(function (req) {
          cache.match(req).then(function (res) {
            const at = res ? Number(res.headers.get('X-TTS-At')) : 0;
            if (at && now - at > CACHE_MAX_AGE) cache.delete(req);
          }).catch(function () {});
        });
      });
    }).catch(function () {});
  }

  /**
   * 取一段音频：内存 → CacheStorage → 网络；同键请求去重。
   * @param {Object} seg
   * @param {{voice:string, rate:number}} opts
   * @returns {Promise<{url:string, key:string, hit:boolean}>}
   */
  function getAudio(seg, opts) {
    return hashKey(opts.voice, opts.rate, seg.text).then(function (memKey) {
      const mem = memGet(memKey);
      if (mem) return { url: mem.url, key: memKey, hit: true };

      const running = P.inflight.get(memKey);
      if (running) return running;

      const job = cacheGet(memKey).then(function (blob) {
        if (blob && blob.size > 0) return { blob: blob, hit: true, key: memKey };
        return TG.api.tts({ text: seg.text, voice: opts.voice, rate: opts.rate }).then(function (env) {
          if (!env.ok || !env.data) {
            const err = new Error(env.message || '音频合成失败');
            err.reason = env.reason || 'engine';
            err.status = env.status;
            throw err;
          }
          const key = env.cacheKey || memKey;
          cachePut(key, env.data);
          return { blob: env.data, hit: !!env.cacheHit, key: key };
        });
      }).then(function (res) {
        const url = URL.createObjectURL(res.blob);
        memPut(res.key, url, res.blob.size);
        return { url: url, key: res.key, hit: res.hit };
      });

      P.inflight.set(memKey, job);
      const clear = function () {
        P.inflight.delete(memKey);
      };
      job.then(clear, clear);
      return job;
    });
  }

  /** 预取下一段：仅 playing 且在线且并发 ≤2。 */
  function prefetch(index) {
    if (!TG.env.online()) return;
    const seg = P.segs[index];
    if (!seg) return;
    if (P.inflight.size >= PREFETCH_MAX) return;
    if (P.engine !== 'edge') return;
    const opts = { voice: P.voice, rate: P.rate };
    hashKey(opts.voice, opts.rate, seg.text).then(function (key) {
      if (P.cache.has(key)) return;
      getAudio(seg, opts).catch(function () {
        /* 预取失败静默，真正播放时会重试 */
      });
    });
  }

  /* ==========================================================================
   * 5. Engine：edge（真实音频）
   * ========================================================================== */

  function loadEdge(seg, opts, cb) {
    return getAudio(seg, opts).then(function (res) {
      return new Promise(function (resolve, reject) {
        const audio = new Audio();
        let settled = false;
        const speaker = {
          kind: 'edge',
          duration: null,
          position: 0,
          estimated: false,
          play: function () {
            const p = audio.play();
            if (p && typeof p.catch === 'function') {
              p.catch(function () {
                /* 无用户手势时浏览器拒绝播放：保持 paused，由 UI 引导点按 */
                if (P.state === 'playing') setState('paused');
              });
            }
          },
          pause: function () {
            audio.pause();
          },
          seek: function (sec) {
            const n = Number(sec);
            if (!Number.isFinite(n)) return;
            try {
              audio.currentTime = Math.max(0, Math.min(n, speaker.duration || n));
            } catch (err) {
              /* 元数据未就绪时忽略 */
            }
            speaker.position = audio.currentTime;
          },
          stop: function () {
            try {
              audio.pause();
              audio.removeAttribute('src');
              audio.load();
            } catch (err) {
              /* ignore */
            }
          },
          dispose: function () {
            speaker.stop();
          }
        };

        audio.addEventListener('loadedmetadata', function () {
          const d = Number(audio.duration);
          speaker.duration = Number.isFinite(d) && d > 0 ? d : null;
          if (!settled) {
            settled = true;
            // 先 resolve 再回调都不影响：speaker 由回调直接带走，避免 P.speaker 还是旧值
            cb.onReady(speaker.duration, speaker);
            resolve(speaker);
          }
        });
        audio.addEventListener('timeupdate', function () {
          speaker.position = audio.currentTime;
          cb.onTime(audio.currentTime, speaker.duration);
        });
        audio.addEventListener('ended', function () {
          cb.onEnd();
        });
        audio.addEventListener('error', function () {
          if (!settled) {
            settled = true;
            reject(new Error('audio_error'));
            return;
          }
          cb.onError(new Error('audio_error'));
        });

        audio.preload = 'auto';
        audio.src = res.url;
        audio.load();
      });
    });
  }

  /* ==========================================================================
   * 6. Engine：system（SpeechSynthesis 回退）
   * ========================================================================== */

  function pickChineseVoice() {
    const synth = window.speechSynthesis;
    if (!synth || typeof synth.getVoices !== 'function') return null;
    let list = [];
    try {
      list = synth.getVoices() || [];
    } catch (err) {
      return null;
    }
    for (let i = 0; i < list.length; i += 1) {
      if (/^zh/i.test(String(list[i].lang || ''))) return list[i];
    }
    return null;
  }

  function loadSystem(seg, opts, cb) {
    return new Promise(function (resolve, reject) {
      if (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== 'function') {
        reject(new Error('speech_unsupported'));
        return;
      }
      const utter = new window.SpeechSynthesisUtterance(seg.text);
      utter.lang = 'zh-CN';
      const voice = pickChineseVoice();
      if (voice) utter.voice = voice;
      utter.rate = SYSTEM_RATE[opts.rate] || 1;
      const est = Math.max(0.6, seg.chars / CHARS_PER_SEC / (opts.rate || 1));

      const speaker = {
        kind: 'system',
        duration: null,
        position: 0,
        estimated: true,
        est: est,
        utter: utter,
        play: function () {
          window.speechSynthesis.speak(utter);
        },
        pause: function () {
          try {
            window.speechSynthesis.pause();
          } catch (err) {
            /* ignore */
          }
        },
        seek: function (sec) {
          const n = Number(sec);
          speaker.position = Number.isFinite(n) ? Math.max(0, Math.min(n, est)) : 0;
        },
        stop: function () {
          try {
            window.speechSynthesis.cancel();
          } catch (err) {
            /* ignore */
          }
        },
        dispose: function () {
          speaker.stop();
        }
      };

      utter.onboundary = function (ev) {
        const idx = Number(ev && ev.charIndex);
        if (!Number.isFinite(idx) || !seg.chars) return;
        speaker.position = Math.max(0, Math.min(est, (idx / seg.chars) * est));
        cb.onTime(speaker.position, null);
      };
      utter.onend = function () {
        cb.onEnd();
      };
      utter.onerror = function (ev) {
        const code = String((ev && ev.error) || '');
        if (code === 'interrupted' || code === 'canceled') return;
        cb.onError(new Error(code || 'speech_error'));
      };

      cb.onReady(null, speaker);
      resolve(speaker);
    });
  }

  /* ==========================================================================
   * 7. 状态机
   * ========================================================================== */

  function emit() {
    TG.bus.emit('tg:player-state', {
      state: P.state,
      segIndex: P.segIndex,
      segCount: P.segs.length,
      articleId: P.articleId
    });
    // 轻量可观测钩子（QA 自动化用；不影响视觉）
    const root = document.documentElement;
    if (root) {
      root.setAttribute('data-tg-player', P.state);
      const ms = navigator.mediaSession;
      root.setAttribute('data-tg-media', (ms && ms.playbackState) || 'none');
    }
  }

  function setState(next) {
    if (P.state === next) return;
    P.state = next;
    syncMini();
    syncPanel();
    syncMediaSession();
    emit();
  }

  /** 进入 idle（有 segs 但未播放）。 */
  function setIdle() {
    stopSpeaker();
    P.paraIdx = -1;
    if (TG.reader) TG.reader.highlight(-1);
    setState('idle');
  }

  function stopSpeaker() {
    if (!P.speaker) return;
    try {
      P.speaker.stop();
    } catch (err) {
      /* ignore */
    }
    P.speaker = null;
  }

  /**
   * 准备并播放某一段。
   * @param {number} index 段序号
   * @param {number} [offset] 段内偏移（秒）
   */
  function playAt(index, offset) {
    if (!P.segs.length) return;
    // 统一总闸：next/prev/进度跳转/错误重试最终都会走到这里。
    // 纯云端未配置时绝不启动系统语音，只给一次明确、可操作的提示。
    if (!canReadAloud()) {
      warnCannotRead();
      return;
    }
    const target = U.clamp(index, 0, P.segs.length - 1);
    P.token += 1;
    const token = P.token;
    const seg = P.segs[target];

    // 探测已明确云端不可用：保留内部降级路径供桌面 Web Speech 使用，
    // 但不再弹「已切换系统语音」——那会误导用户以为朗读已经可用。
    const caps = TG.env.ttsCaps;
    if (P.engine === 'edge' && caps && caps.engine !== 'edge') {
      P.engine = 'system';
    }

    const engine = P.engine === 'system' ? loadSystem : loadEdge;
    const engineId = P.engine;
    const opts = { voice: P.voice, rate: P.rate };

    stopSpeaker();
    P.segIndex = target;
    P.pendingSeek = Number.isFinite(offset) ? offset : null;
    setState('preparing');

    const failKey = P.voice + '|' + P.rate + '|' + seg.text;

    engine(seg, opts, {
      onReady: function (duration, speaker) {
        if (token !== P.token) return;
        if (Number.isFinite(duration) && duration > 0) seg.dur = duration;
        // 引擎在回调里把 speaker 一起交回来：此时 P.speaker 可能还没赋值
        if (speaker) P.speaker = speaker;
        P.paraIdx = seg.paraIndex;
        if (TG.reader) TG.reader.highlight(seg.paraIndex);
        setState('playing');
        if (P.pendingSeek !== null && P.speaker && typeof P.speaker.seek === 'function') {
          P.speaker.seek(P.pendingSeek);
        }
        P.pendingSeek = null;
        if (P.speaker) P.speaker.play();
        startTick();
        syncPanel();
      },
      onTime: function (position, duration) {
        if (token !== P.token) return;
        if (Number.isFinite(duration) && duration > 0) seg.dur = duration;
        syncTime(position);
        const d = segDur(seg);
        if (d > 0 && position / d >= PREFETCH_AT) prefetch(target + 1);
      },
      onEnd: function () {
        if (token !== P.token) return;
        onSegEnd();
      },
      onError: function (err) {
        if (token !== P.token) return;
        onSegError(failKey, err, engineId);
      }
    }).then(function (speaker) {
      if (token !== P.token) {
        try {
          speaker.stop();
        } catch (err) {
          /* ignore */
        }
        return;
      }
      P.speaker = speaker;
      delete P.fail[failKey];
    }).catch(function (err) {
      if (token !== P.token) return;
      onSegError(failKey, err, engineId);
    });
  }

  /** 单段结束：本段结束定时 → 暂停；否则下一段；末段 → ended。 */
  function onSegEnd() {
    if (P.timer.kind === 'seg') {
      P.timer = { kind: 'off', remain: 0, minutes: 0 };
      syncPanel();
      setState('paused');
      stopSpeaker();
      TG.toast('本段结束，已暂停');
      return;
    }
    if (P.segIndex >= P.segs.length - 1) {
      P.paraIdx = -1;
      setState('ended');
      stopSpeaker();
      if (TG.reader) TG.reader.highlight(-1);
      return;
    }
    playAt(P.segIndex + 1, 0);
  }

  /** 单段失败：计数 → 重试一次 → 仍失败则转入 error（或回退 system）。 */
  function onSegError(failKey, err, engineId) {
    const count = (P.fail[failKey] || 0) + 1;
    P.fail[failKey] = count;
    // 失败发生在旧引擎上（探测刚把 edge 切成 system）：静默重试，不打扰用户
    if (engineId && engineId !== P.engine) {
      playAt(P.segIndex, 0);
      return;
    }
    // 3.0.6：即使后端明说「本地 + 云端都没成」，也不要一次就永久切系统——
    // 国产 ROM 常常没有中文语音包，切过去等于彻底没声。先按 FAIL_LIMIT 重试，
    // 首次加载超时 / 刚被重置的本地引擎往往第二段就能出声。
    // 其余 5xx（含 CloudRun 首次冷启动的偶发 503/504）同样走 FAIL_LIMIT 重试。
    const reason = String((err && err.reason) || '');
    const engineUnavailable = reason === 'tts_all_engines_failed' || reason === 'tts_not_attempted';
    if (engineUnavailable) P.engineUnavailable = true;
    if (P.engine === 'edge' && count >= FAIL_LIMIT) {
      switchToSystem(err);
      return;
    }
    if (count < FAIL_LIMIT) {
      TG.toast(engineUnavailable ? '云端语音服务暂不可用，正在重试…' : '本段加载失败，正在重试…', 'warn');
      playAt(P.segIndex, 0);
      return;
    }
    stopSpeaker();
    setState('error');
    // 3.0.9 纯云端：任何合成失败都指向云端服务配置 / 可用性，
    // 不再出现「本机没有可用语音引擎」「去系统设置装语音包」这类错误引导。
    const hint = (err && err.reason === 'busy')
      ? '语音合成排队中，请稍后重试'
      : cloudReadHint();
    if (err && err.reason === 'busy') TG.toast(hint, 'warn');
    else if (shouldWarnCloudUnavailable()) TG.toast(hint, 'warn');
  }

  /** edge → system 一次性回退。 */
  function switchToSystem(err) {
    if (P.engine === 'system') {
      stopSpeaker();
      setState('error');
      return;
    }
    P.engine = 'system';
    P.fail = {};
    stopSpeaker();
    if (!P.systemWarned) {
      P.systemWarned = true;
      if (shouldWarnCloudUnavailable()) TG.toast(cloudReadHint(), 'warn');
    }
    playAt(P.segIndex, 0);
  }

  /* ==========================================================================
   * 8. 播放控制
   * ========================================================================== */

  function play() {
    if (!P.segs.length) return;
    // 只有主动点播放/朗读才会走到这里；云端未配置时给出可操作提示，
    // 不启动系统语音、不制造「正在朗读」的假状态。
    if (!canReadAloud()) {
      warnCannotRead();
      return;
    }
    if (P.state === 'playing') return;
    if (P.state === 'ended') {
      P.segIndex = 0;
      playAt(0, 0);
      return;
    }
    if (P.state === 'paused' && P.speaker) {
      setState('playing');
      P.speaker.play();
      startTick();
      return;
    }
    playAt(P.segIndex, 0);
  }

  function pause() {
    if (P.state !== 'playing' && P.state !== 'preparing') return;
    if (P.speaker) P.speaker.pause();
    setState('paused');
  }

  function toggle() {
    if (P.state === 'playing') pause();
    else play();
  }

  function next() {
    if (!P.segs.length) return;
    if (P.segIndex >= P.segs.length - 1) {
      P.segIndex = 0;
      playAt(0, 0);
      return;
    }
    playAt(P.segIndex + 1, 0);
  }

  function prev() {
    if (!P.segs.length) return;
    if (P.segIndex <= 0) {
      playAt(0, 0);
      return;
    }
    playAt(P.segIndex - 1, 0);
  }

  /** 时间轴：整篇的位置/总长（未知时长的段用估算值，标注 ≈）。 */
  function timeline() {
    let before = 0;
    let total = 0;
    let unknown = false;
    for (let i = 0; i < P.segs.length; i += 1) {
      const seg = P.segs[i];
      const known = Number(seg.dur) > 0;
      if (!known) unknown = true;
      const d = known ? Number(seg.dur) : estDur(seg);
      if (i < P.segIndex) before += d;
      total += d;
    }
    let inside = 0;
    if (P.speaker && Number.isFinite(Number(P.speaker.position))) {
      inside = Number(P.speaker.position);
    }
    const cur = Math.min(before + inside, total);
    return { cur: cur, total: total, unknown: unknown, ratio: total > 0 ? cur / total : 0 };
  }

  /**
   * 按整篇比例跳转。
   * @param {number} ratio 0–1
   * @param {{resume?:boolean}} [opts]
   */
  function seekRatio(ratio, opts) {
    if (!P.segs.length || !P.totalChars) return;
    const r = U.clamp(ratio, 0, 1);
    const targetChars = r * P.totalChars;
    let idx = 0;
    while (idx < P.segs.length - 1 && P.charsBefore[idx] + P.segs[idx].chars <= targetChars) {
      idx += 1;
    }
    const inside = Math.max(0, targetChars - P.charsBefore[idx]);
    const segChars = P.segs[idx].chars || 1;
    const segRatio = U.clamp(inside / segChars, 0, 1);
    const offset = segRatio * segDur(P.segs[idx]);

    if (P.engine === 'edge' && idx === P.segIndex && P.speaker && P.speaker.duration) {
      setState('seeking');
      P.speaker.seek(offset);
      if (!opts || opts.resume !== false) {
        setState('playing');
        P.speaker.play();
      } else {
        setState('paused');
      }
      syncTime(offset);
      return;
    }
    playAt(idx, offset);
  }

  function setVoice(id) {
    const voice = String(id || '').trim();
    if (!voice) return;
    // 只接受当前引擎真实支持的音色，避免「切换成功」但声音不变。
    const supported = voicesOf();
    if (!supported.some(function (v) { return v.id === voice; })) {
      TG.toast(CLOUD_UNCONFIGURED_HINT, 'warn');
      return;
    }
    const wasPlaying = P.state === 'playing' || P.state === 'preparing';
    P.voice = voice;
    savePrefs();
    if (wasPlaying) playAt(P.segIndex, 0);
    else if (P.state !== 'closed') {
      P.speaker = null;
      syncPanel();
    }
    syncMini();
    TG.toast('音色已切换');
  }

  function setRate(rate) {
    const value = Number(rate);
    if (!RATES.length) return;
    let best = RATES[0];
    RATES.forEach(function (item) {
      if (Math.abs(item - value) < Math.abs(best - value)) best = item;
    });
    const wasPlaying = P.state === 'playing' || P.state === 'preparing';
    P.rate = best;
    savePrefs();
    if (wasPlaying) playAt(P.segIndex, 0);
    syncPanel();
    syncMini();
    TG.toast('语速 ' + best.toFixed(2) + '×');
  }

  /** 定时关闭：off / min(分钟) / seg。暂停时倒计时冻结。 */
  function setTimer(kind, minutes) {
    const k = kind === 'min' || kind === 'seg' ? kind : 'off';
    const m = Number(minutes) || 0;
    if (k === 'min') {
      const remain = Math.max(1, Math.round(m * 60));
      P.timer = { kind: 'min', remain: remain, minutes: m };
      startTick();
      TG.toast('定时 ' + m + ' 分钟后暂停');
    } else if (k === 'seg') {
      P.timer = { kind: 'seg', remain: 0, minutes: 0 };
      TG.toast('本段结束后暂停');
    } else {
      P.timer = { kind: 'off', remain: 0, minutes: 0 };
      stopTimer();
      TG.toast('定时已关闭');
    }
    syncPanel();
    syncSheetTimer();
  }

  function stopTimer() {
    if (P.tickTimer) {
      clearInterval(P.tickTimer);
      P.tickTimer = 0;
    }
  }

  /** 250ms tick：推进定时倒计时（仅 playing 时走）。 */
  function startTick() {
    if (P.tickTimer) return;
    let acc = 0;
    P.tickTimer = setInterval(function () {
      if (P.state !== 'playing') return;
      acc += TICK_MS;
      if (acc < 1000) return;
      acc = 0;
      if (P.timer.kind === 'min' && P.timer.remain > 0) {
        P.timer.remain -= 1;
        if (P.timer.remain <= 0) {
          P.timer = { kind: 'off', remain: 0, minutes: 0 };
          pause();
          TG.toast('定时结束，已暂停');
        }
        syncPanel();
        syncSheetTimer();
      }
    }, TICK_MS);
  }

  /* ==========================================================================
   * 9. MediaSession
   * ========================================================================== */

  function syncMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    if (P.state === 'closed') {
      try {
        ms.playbackState = 'none';
      } catch (err) {
        /* ignore */
      }
      return;
    }
    try {
      ms.playbackState = P.state === 'playing' ? 'playing' : 'paused';
    } catch (err) {
      /* ignore */
    }
    if (P.segs.length && typeof ms.setPositionState === 'function') {
      const seg = P.segs[P.segIndex];
      const dur = seg ? segDur(seg) : 0;
      const pos = P.speaker && Number.isFinite(Number(P.speaker.position))
        ? Math.min(Number(P.speaker.position), dur || 1)
        : 0;
      try {
        ms.setPositionState({
          duration: Math.max(1, dur || 1),
          position: Math.max(0, Math.min(pos, Math.max(1, dur || 1))),
          playbackRate: P.rate || 1
        });
      } catch (err) {
        /* duration 为 0 / 越界时浏览器抛错，忽略即可 */
      }
    }
  }

  function setMetadata(article) {
    const ms = navigator.mediaSession;
    if (!ms || typeof window.MediaMetadata !== 'function' || !article) return;
    const art = article.image ? String(article.image) : '';
    try {
      ms.metadata = new window.MediaMetadata({
        title: String(article.title || ''),
        artist: String(article.author || '佚名'),
        album: '中国灵异网 · 夜读',
        artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : []
      });
    } catch (err) {
      /* 元数据不可用不影响播放 */
    }
  }

  function initMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms || typeof ms.setActionHandler !== 'function') return;
    const bind = function (action, fn) {
      try {
        ms.setActionHandler(action, fn);
      } catch (err) {
        /* 不支持的动作忽略 */
      }
    };
    bind('play', function () {
      play();
    });
    bind('pause', function () {
      pause();
    });
    bind('previoustrack', function () {
      prev();
    });
    bind('nexttrack', function () {
      next();
    });
    bind('seekbackward', function () {
      const t = timeline();
      seekRatio((t.cur - 15) / Math.max(1, t.total));
    });
    bind('seekforward', function () {
      const t = timeline();
      seekRatio((t.cur + 15) / Math.max(1, t.total));
    });
    bind('stop', function () {
      pause();
    });
  }

  /* ==========================================================================
   * 10. 迷你条（层 10）
   * ========================================================================== */

  function miniHTML() {
    const article = P.article || {};
    const t = timeline();
    const playing = P.state === 'playing' || P.state === 'preparing';
    return '<div class="tg-mini__in">' +
      '<button class="tg-mini__body" type="button" data-action="mini-open" aria-label="打开播放器">' +
        ui.cover(article, 'tg-cover--mini') +
        '<span class="tg-mini__main">' +
          '<span class="tg-mini__title">' + esc(article.title || '') + '</span>' +
          '<span class="tg-mini__meta">' + esc(voiceName(P.voice) + ' · 第 ' + (P.segIndex + 1) + '/' + (P.segs.length || 0) + ' 段') + '</span>' +
        '</span>' +
      '</button>' +
      '<button class="tg-iconbtn tg-mini__btn" type="button" data-action="player-toggle" aria-label="' + (playing ? '暂停' : '播放') + '">' +
        icon(playing ? 'i-pause' : 'i-play') +
      '</button>' +
      '<button class="tg-iconbtn tg-mini__btn" type="button" data-action="player-close" aria-label="停止并关闭">' +
        icon('i-close') +
      '</button>' +
      '<span class="tg-mini__bar" aria-hidden="true"><i style="width:' + Math.round(t.ratio * 100) + '%"></i></span>' +
      '</div>';
  }

  function syncMini() {
    const host = document.getElementById('mini');
    const app = document.getElementById('app');
    const open = P.state !== 'closed' && !!P.articleId;
    if (app) app.style.setProperty('--mini-h', open ? MINI_H : '0px');
    if (!host) return;
    if (!open) {
      host.innerHTML = '';
      return;
    }
    host.innerHTML = miniHTML();
  }

  /* ==========================================================================
   * 11. 全屏面板（层 50）
   * ========================================================================== */

  function voiceName(id) {
    const list = voicesOf();
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].id === id) return list[i].name || id;
    }
    return '云端音色未配置';
  }

  function timerLabel() {
    if (P.timer.kind === 'min') return '定时 ' + fmtTime(P.timer.remain);
    if (P.timer.kind === 'seg') return '本段结束';
    return '定时 关';
  }

  function playIcon() {
    if (P.state === 'preparing') return '<span class="tg-player__spin" aria-hidden="true"></span>';
    if (P.state === 'error') return icon('i-refresh');
    if (P.state === 'playing') return icon('i-pause');
    if (P.state === 'ended') return icon('i-refresh');
    return icon('i-play');
  }

  function currentParaText() {
    const seg = P.segs[P.segIndex];
    if (!seg) return '';
    return seg.text;
  }

  function panelHTML() {
    const article = P.article || {};
    const t = timeline();
    const approx = t.unknown ? '<span class="tg-player__approx">≈</span>' : '';
    const totalN = P.segs.length || 0;
    return '<div class="tg-player">' +
      '<div class="tg-player__grab" aria-hidden="true"></div>' +
      '<div class="tg-player__bar">' +
        '<button class="tg-iconbtn tg-player__closedown" type="button" data-action="player-panel-close" aria-label="收起播放器">' +
          icon('i-chevron') + '</button>' +
        '<span class="tg-player__bartitle">正在朗读</span>' +
        '<button class="tg-iconbtn' + (P.timer.kind !== 'off' ? ' is-active' : '') + '" type="button" data-action="player-timer" aria-label="定时关闭">' +
          icon('i-timer') + '</button>' +
        '<button class="tg-iconbtn" type="button" data-action="player-voice" aria-label="音色">' +
          icon('i-voice') + '</button>' +
      '</div>' +
      '<div class="tg-player__body">' +
        '<div class="tg-player__hero">' +
          ui.cover(article, 'tg-cover--p') +
          '<div class="tg-player__head">' +
            '<div class="tg-player__title">' + esc(article.title || '') + '</div>' +
            '<div class="tg-player__sub">' +
              esc((article.author || '佚名') + ' · ' + voiceName(P.voice) + ' · ' + P.rate.toFixed(2) + '×') +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="tg-player__seek">' +
          '<input class="tg-player__range" type="range" min="0" max="1000" step="1" ' +
            'value="' + Math.round(t.ratio * 1000) + '" aria-label="播放进度" data-ref="range" />' +
          '<div class="tg-player__times">' +
            '<span data-ref="cur">' + approx + fmtTime(t.cur) + '</span>' +
            '<span data-ref="total">' + approx + fmtTime(t.total) + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="tg-player__para" data-ref="para">' + esc(currentParaText()) + '</div>' +
        '<div class="tg-player__controls">' +
          '<button class="tg-player__skip" type="button" data-action="player-prev" aria-label="上一段"' +
            (P.segIndex <= 0 ? ' disabled aria-disabled="true"' : '') + '>' +
            icon('i-prev-seg') + '<span>上段</span></button>' +
          '<button class="tg-player__main" type="button" data-action="player-toggle" aria-label="' +
            (P.state === 'playing' ? '暂停' : '播放') + '">' + playIcon() + '</button>' +
          '<button class="tg-player__skip" type="button" data-action="player-next" aria-label="' +
            (P.segIndex >= totalN - 1 ? '重新播放' : '下一段') + '">' +
            icon('i-next-seg') + '<span>' + (P.segIndex >= totalN - 1 ? '重新播放' : '下段') + '</span></button>' +
        '</div>' +
        '<div class="tg-player__foot">' +
          '<button class="tg-player__rate" type="button" data-action="player-rate" aria-label="语速">' +
            P.rate.toFixed(2) + '×</button>' +
          '<button class="tg-player__footbtn" type="button" data-action="player-timer" aria-label="定时关闭">' +
            esc(timerLabel()) + '</button>' +
          '<span class="tg-player__segnum">第 ' + (P.segIndex + 1) + '/' + (totalN || 0) + ' 段</span>' +
        '</div>' +
      '</div>' +
      '</div>';
  }

  function renderPanel() {
    const el = ui.layer('player');
    if (!el) return;
    el.innerHTML = panelHTML();
    refs = {
      range: el.querySelector('[data-ref="range"]'),
      cur: el.querySelector('[data-ref="cur"]'),
      total: el.querySelector('[data-ref="total"]'),
      para: el.querySelector('[data-ref="para"]')
    };
    syncTime();
  }

  /** 面板轻量同步（不重建 DOM，避免拖拽被打断）。 */
  function syncPanel() {
    if (!panelOpen) return;
    const el = ui.layer('player');
    if (!el) return;
    const main = el.querySelector('.tg-player__main');
    if (main) {
      main.innerHTML = playIcon();
      main.setAttribute('aria-label', P.state === 'playing' ? '暂停' : '播放');
    }
    const para = el.querySelector('[data-ref="para"]');
    if (para) para.textContent = currentParaText();
    const segnum = el.querySelector('.tg-player__segnum');
    if (segnum) segnum.textContent = '第 ' + (P.segIndex + 1) + '/' + (P.segs.length || 0) + ' 段';
    const timerBtn = el.querySelector('.tg-player__footbtn');
    if (timerBtn) timerBtn.textContent = timerLabel();
    const rateBtn = el.querySelector('.tg-player__rate');
    if (rateBtn) rateBtn.textContent = P.rate.toFixed(2) + '×';
    const sub = el.querySelector('.tg-player__sub');
    if (sub) {
      sub.textContent = ((P.article && P.article.author) || '佚名') + ' · ' + voiceName(P.voice) + ' · ' + P.rate.toFixed(2) + '×';
    }
    const prevBtn = el.querySelector('[data-action="player-prev"]');
    if (prevBtn) {
      const off = P.segIndex <= 0;
      prevBtn.disabled = off;
      prevBtn.setAttribute('aria-disabled', off ? 'true' : 'false');
    }
    const nextBtn = el.querySelector('[data-action="player-next"]');
    if (nextBtn) {
      const last = P.segIndex >= P.segs.length - 1;
      nextBtn.querySelector('span').textContent = last ? '重新播放' : '下段';
      nextBtn.setAttribute('aria-label', last ? '重新播放' : '下一段');
    }
    syncTime();
  }

  /** 只更新进度/时间（timeupdate 高频调用）。 */
  function syncTime(position) {
    if (!panelOpen || !refs.range) return;
    const t = timeline();
    const ratio = dragRatio === null ? t.ratio : dragRatio;
    if (dragRatio === null) refs.range.value = String(Math.round(ratio * 1000));
    refs.range.style.setProperty('--fill', (ratio * 100).toFixed(2) + '%');
    if (refs.cur) refs.cur.textContent = (t.unknown ? '≈' : '') + fmtTime(t.cur);
    if (refs.total) refs.total.textContent = (t.unknown ? '≈' : '') + fmtTime(t.total);
    // 迷你条进度只改宽度，避免整块重绘
    const miniBar = document.querySelector('#mini .tg-mini__bar i');
    if (miniBar) miniBar.style.width = Math.round(t.ratio * 100) + '%';
    if (Number.isFinite(Number(position))) syncMediaSession();
  }

  function openPanel() {
    if (!P.articleId) return;
    const el = ui.layer('player');
    if (!el) return;
    if (panelOpen) return;
    renderPanel();
    ui.stack.push('player');
    panelOpen = true;
  }

  /** 收起面板但保留播放（停止播放只能用 close()）。 */
  function closePanel() {
    if (!panelOpen) return;
    panelOpen = false;
    refs = {};
    const top = ui.stack.top();
    if (top && top.name === 'player') ui.stack.pop();
    syncMini();
  }

  /* ==========================================================================
   * 12. 音色 / 定时 / 语速 sheet（层 70）
   * ========================================================================== */

  /** 当前实际参与合成的原生命名（local / cloud / edge / none）。 */
  function ttsEngineOf(caps) {
    const fields = caps.statusFields || {};
    return String(fields.engine || caps.ttsEngine || caps.engine || '').toLowerCase();
  }

  /** 3.0.9 起离线引擎已移除，永远不存在「只有本地音色」的场景。 */
  function isLocalOnlyCaps() {
    return false;
  }

  /** 云端服务是否已配置（即使暂未就绪也允许展示配置项提示，而不是假音色）。 */
  function isCloudConfigured(caps) {
    const fields = caps.statusFields || {};
    return caps.cloudConfigured === true || fields.cloudConfigured === true ||
      !!(fields.ttsCloud && fields.ttsCloud.configured);
  }

  /** 只有确认云端（或旧版 edge 探测）可用时，才允许展示云端多音色。 */
  function isCloudVoiceCaps(caps) {
    const engine = ttsEngineOf(caps);
    const fields = caps.statusFields || {};
    return engine === 'cloud' || engine === 'edge' ||
      caps.cloudAvailable === true || fields.cloudAvailable === true;
  }

  /** 本地 sherpa-onnx 离线模型是否已就绪（3.1.4 第 2 层兜底）。 */
  function isLocalVoiceCaps(caps) {
    const fields = caps.statusFields || {};
    return caps.localAvailable === true || fields.localAvailable === true ||
      (Array.isArray(caps.voices) && caps.voices.some(function (v) {
        return v && v.id === LOCAL_VOICE_ID;
      }));
  }

  /**
   * 当前是否具备真实可用的朗读能力（云端或本地离线），不把 Web Speech 当兜底。
   * @returns {boolean}
   */
  function canReadAloud() {
    const caps = TG.env.ttsCaps || {};
    return isCloudVoiceCaps(caps) || isLocalVoiceCaps(caps);
  }

  /** 当前音色是否是本地离线音色（晓文 / offline: 前缀）。 */
  function isLocalVoiceId(id) {
    const value = String(id || '');
    return value === LOCAL_VOICE_ID || value.indexOf('offline:') === 0;
  }

  /** 是否正在出声或正在准备音频：此时任何「切离线」提示都是误导。 */
  function isSpeakingNow() {
    return P.state === 'playing' || P.state === 'preparing';
  }

  /**
   * 只有「当前音色是云端音色、且云端确实不可用」才值得弹云端提示。
   * 已选离线音色或正在朗读时一律静默，避免反复弹窗遮挡播放键。
   */
  function shouldWarnCloudUnavailable() {
    if (isLocalVoiceId(P.voice) || isSpeakingNow()) return false;
    const caps = TG.env.ttsCaps || {};
    return !isCloudVoiceCaps(caps) || !!caps.reason;
  }

  /** 点朗读但确实没有可用音频时的唯一提示出口。 */
  function warnCannotRead() {
    const caps = TG.env.ttsCaps || {};
    if (isLocalVoiceId(P.voice) && !isLocalVoiceCaps(caps)) {
      TG.toast('离线语音包尚未下载完成，联网后会自动下载，也可在「音色」里改用云端音色。', 'warn');
      return;
    }
    if (shouldWarnCloudUnavailable()) TG.toast(cloudReadHint(), 'warn');
  }

  /**
   * 未就绪时的用户提示：区分「未配置」「云端暂不可用」「已在离线朗读」三种情况。
   * @returns {string}
   */
  function cloudReadHint() {
    if (isLocalVoiceId(P.voice) || isSpeakingNow()) return OFFLINE_IN_USE_HINT;
    const caps = TG.env.ttsCaps || {};
    const reason = String(caps.reason || '');
    if (isLocalVoiceCaps(caps)) {
      return '云端语音暂不可用，可在「音色」里选择「晓文（离线）」离线朗读。';
    }
    if (!isCloudConfigured(caps) || reason === 'tts_not_configured') return CLOUD_READ_HINT;
    return '云端语音服务暂不可用（' + (reason || '未就绪') +
      '），请稍后重试；若持续不可用，请联系管理员检查云端 TTS 配置。';
  }

  /**
   * 当前真实可选的云端音色（3.1.4：主数据源为网关动态目录）。
   * 原生 /api/tts/status 报告列表时优先使用真实列表；仅当列表为空时才用内置兜底。
   */
  function voicesOf() {
    const caps = TG.env.ttsCaps || {};
    const cloudOk = isCloudVoiceCaps(caps);
    const localOk = isLocalVoiceCaps(caps);
    if (!cloudOk && !localOk) return [];
    const seen = Object.create(null);
    const out = [];
    function add(v) {
      if (!v || typeof v !== 'object') return;
      const id = String(v.id || '').trim();
      if (!id || seen[id]) return;
      seen[id] = true;
      out.push({
        id: id,
        name: String(v.name || v.displayName || id),
        gender: String(v.gender || ''),
        tags: Array.isArray(v.tags) ? v.tags.map(String).filter(Boolean) : []
      });
    }
    (Array.isArray(caps.voices) ? caps.voices : []).forEach(add);
    // 内置兜底只代表在线音色：云端未就绪时绝不能凭空列出假音色。
    if (cloudOk && !out.some(function (v) { return v.id !== LOCAL_VOICE_ID; })) {
      FALLBACK_VOICES.forEach(add);
    }
    // 本地模型已就绪但 caps 未带出来时补上（向前兼容旧版 Router）。
    if (localOk && !seen[LOCAL_VOICE_ID]) {
      add({ id: LOCAL_VOICE_ID, name: '晓文（离线）', gender: '女', tags: ['离线可用', '本地', '女声'] });
    }
    return out;
  }

  /** 方言/地区标签优先，其次按性别分组，供音色 sheet 渲染分组标题。 */
  function voiceGroupOf(v) {
    const text = [v.gender || ''].concat(v.tags || []).join(' ');
    if (/离线可用|本地/.test(text)) return '离线兜底';
    if (/小米|MiMo/.test(text)) return '小米 MiMo 音色';
    if (/方言|粤语|香港|台湾|辽宁|陕西|四川|东北|闽南/.test(text)) return '方言与地区';
    if (/女/.test(text)) return '普通话 · 女声';
    if (/男/.test(text)) return '普通话 · 男声';
    return '其他音色';
  }

  function groupVoices(list) {
    const order = ['普通话 · 女声', '普通话 · 男声', '方言与地区', '小米 MiMo 音色', '离线兜底', '其他音色'];
    const map = {};
    list.forEach(function (v) {
      const g = voiceGroupOf(v);
      (map[g] || (map[g] = [])).push(v);
    });
    return order.filter(function (g) { return map[g] && map[g].length; }).map(function (g) {
      return { label: g, items: map[g] };
    });
  }

  function sheetShell(title, body) {
    return '<div class="tg-sheet tg-sheet--player" role="document">' +
      '<div class="tg-sheet__grab" aria-hidden="true"></div>' +
      '<div class="tg-sheet__head">' +
        '<span class="tg-sheet__title">' + esc(title) + '</span>' +
        '<button class="tg-iconbtn" type="button" aria-label="关闭" data-action="close" data-layer="sheet">' +
          icon('i-close') + '</button>' +
      '</div>' +
      '<div class="tg-sheet__body">' + body + '</div>' +
      '</div>';
  }

  /**
   * 小米 MiMo Key 的运行期配置区。Key 只 POST 给本地 Kotlin 代理（存 SharedPreferences），
   * 不进随包资产、不写 localStorage；保存后立即清空输入框，避免留在 DOM 里。
   */
  function mimoSetupHTML(caps) {
    const configured = isCloudConfigured(caps);
    return '<div class="tg-vsheet__mimo">' +
      '<div class="tg-vsheet__hint">' + (configured
        ? '小米 MiMo 已启用。Key 撤销或重建后，可在下方粘贴新 Key 覆盖。'
        : '小米 MiMo 免部署直连：粘贴 API Key 后即可使用 9 个云端音色（Key 只存本机，不随包发布）。') + '</div>' +
      '<input id="tg-mimo-key" type="password" placeholder="粘贴 sk- 开头的小米 MiMo Key" autocomplete="off" ' +
      'style="width:100%;box-sizing:border-box;margin:8px 0;padding:10px 12px;border:1px solid rgba(128,128,128,.35);' +
      'border-radius:10px;background:rgba(127,127,127,.08);color:inherit;font-size:14px;" />' +
      '<button class="tg-btn tg-btn--ghost tg-btn--block" type="button" data-action="player-save-mimo-key">' +
      (configured ? '更新小米 Key' : '保存并启用小米音色') + '</button>' +
      '</div>';
  }

  function voiceSheetHTML() {
    const caps = TG.env.ttsCaps || {};
    const realVoices = voicesOf();
    const reprobeBtn = '<button class="tg-btn tg-btn--ghost tg-btn--block tg-vsheet__reprobe" type="button" data-action="player-reprobe">重新探测音色</button>';
    // 云端与本地离线都不可用时才显示提示，绝不列出假音色。
    if (!isCloudVoiceCaps(caps) && !isLocalVoiceCaps(caps)) {
      const reason = String(caps.reason || '');
      const hint = !isCloudConfigured(caps)
        ? CLOUD_UNCONFIGURED_HINT
        : (reason === 'tts_not_configured'
          ? CLOUD_UNCONFIGURED_HINT
          : '云端语音服务暂不可用（' + (reason || '未就绪') + '）。请检查网络与 tts-cloud.json 配置后重试。');
      return '<div class="tg-vsheet__system">' + esc(hint) + '</div>' +
        mimoSetupHTML(caps) +
        '<div class="tg-vsheet__hint">离线语音包会在联网后自动下载，下载完成即可离线朗读。</div>' + reprobeBtn;
    }
    const list = realVoices.length
      ? '<div class="tg-vsheet__hint">可用音色 ' + realVoices.length + ' 个（云端 + 离线兜底）</div>' +
        groupVoices(realVoices).map(function (group) {
          return '<div class="tg-vsheet__hint">' + esc(group.label) + '（' + group.items.length + '）</div>' +
            '<div class="tg-vsheet">' + group.items.map(function (v) {
              const active = v.id === P.voice;
              const tags = (v.tags || []).join(' · ');
              return '<button class="tg-vsheet__item' + (active ? ' is-active' : '') + '" type="button" ' +
                'data-action="player-pick-voice" data-id="' + esc(v.id) + '">' +
                '<span class="tg-vsheet__name">' + esc(v.name || v.id) + '</span>' +
                '<span class="tg-vsheet__tags">' + esc(tags || v.gender || '') + '</span>' +
                (active ? '<span class="tg-vsheet__check">' + icon('i-check') + '</span>' : '') +
                '</button>';
            }).join('') + '</div>';
        }).join('')
      : '<div class="tg-vsheet__empty">云端已就绪但尚未读到音色列表，点下方「重新探测」。</div>';
    return list +
      mimoSetupHTML(caps) +
      '<button class="tg-btn tg-btn--ghost tg-btn--block tg-vsheet__preview" type="button" data-action="player-preview">试听 3 秒</button>' +
      (realVoices.length ? '' : reprobeBtn);
  }

  /** 当前音色不在设备音色表里时，切到第一个可用音色（换机/换系统语音包后不会静默失效）。 */
  function ensureVoiceAvailable() {
    const list = voicesOf();
    if (!list.length) return;
    const exists = list.some(function (v) {
      return v.id === P.voice;
    });
    if (exists) return;
    P.voice = list[0].id;
    TG.store.set('player', { voice: P.voice, rate: P.rate });
  }

  function timerSheetHTML() {
    return '<div class="tg-tsheet">' + TIMER_OPTS.map(function (opt) {
      const active = (P.timer.kind === opt.kind) &&
        (opt.kind !== 'min' || P.timer.minutes === opt.minutes);
      return '<button class="tg-tsheet__item' + (active ? ' is-active' : '') + '" type="button" ' +
        'data-action="player-pick-timer" data-kind="' + opt.kind + '" data-min="' + (opt.minutes || 0) + '">' +
        '<span>' + esc(opt.label) + '</span>' +
        (active ? '<span class="tg-tsheet__check">' + icon('i-check') + '</span>' : '') +
        '</button>';
    }).join('') + '</div>' +
      '<div class="tg-tsheet__hint">倒计时在暂停时也会暂停，睡前可放心设定。</div>';
  }

  function rateSheetHTML() {
    return '<div class="tg-tsheet">' + RATES.map(function (r) {
      const active = Math.abs(r - P.rate) < 0.001;
      return '<button class="tg-tsheet__item' + (active ? ' is-active' : '') + '" type="button" ' +
        'data-action="player-pick-rate" data-rate="' + r + '">' +
        '<span>' + r.toFixed(2) + '×</span>' +
        (active ? '<span class="tg-tsheet__check">' + icon('i-check') + '</span>' : '') +
        '</button>';
    }).join('') + '</div>';
  }

  const SHEET_BUILDERS = {
    voice: { title: '选择音色', body: voiceSheetHTML },
    timer: { title: '定时关闭', body: timerSheetHTML },
    rate: { title: '语速', body: rateSheetHTML }
  };

  function openSheet(kind) {
    const builder = SHEET_BUILDERS[kind];
    if (!builder) return;
    const el = ui.layer('sheet');
    if (!el) return;
    el.innerHTML = sheetShell(builder.title, builder.body());
    ui.stack.push('sheet', { kind: 'player-' + kind });
  }

  function syncSheetTimer() {
    const el = ui.layer('sheet');
    if (!el) return;
    const top = ui.stack.top();
    if (!top || top.name !== 'sheet' || !top.opts || top.opts.kind !== 'player-timer') return;
    el.innerHTML = sheetShell('定时关闭', timerSheetHTML());
  }

  /** 试听：合成固定句，播 3 秒自动停。 */
  function previewVoice() {
    const seg = { text: '夜深了，听一个故事。', chars: 10 };
    TG.toast('正在试听…');
    getAudio(seg, { voice: P.voice, rate: P.rate }).then(function (res) {
      const audio = new Audio(res.url);
      audio.play().catch(function () {
        /* 无手势时忽略 */
      });
      setTimeout(function () {
        try {
          audio.pause();
        } catch (err) {
          /* ignore */
        }
      }, 3000);
    }).catch(function () {
      TG.toast('试听失败，请稍后重试', 'warn');
    });
  }

  /* ==========================================================================
   * 13. 打开 / 关闭
   * ========================================================================== */

  function savePrefs() {
    TG.store.set('player', { voice: P.voice, rate: P.rate });
    const prefs = TG.state.get('prefs');
    if (prefs) TG.state.set({ prefs: { voice: P.voice, rate: P.rate } });
  }

  function loadPrefs() {
    const raw = TG.store.get('player', {}) || {};
    P.voice = raw.voice || (TG.state.get('prefs') || {}).voice || DEFAULT_VOICE;
    const r = Number(raw.rate);
    P.rate = RATES.indexOf(r) >= 0 ? r : 1;
    const caps = TG.env.ttsCaps;
    // 探测尚未完成时先按 edge 走；探测明确 ok:false 之后再降级
    P.engine = !caps || caps.engine === 'edge' ? 'edge' : 'system';
  }

  /** 依据 ttsCaps 决定引擎（探测晚于 open 时也生效）。 */
  function applyCaps() {
    const caps = TG.env.ttsCaps;
    if (!caps) return;
    ensureVoiceAvailable();
    if (caps.engine === 'edge') {
      if (P.engine !== 'edge' && P.state !== 'closed') P.engine = 'edge';
      return;
    }
    if (P.engine !== 'system') {
      P.engine = 'system';
      // 纯云端版：引擎降级只是内部状态，不在这里弹提示。
      // 启动探测（tg:env）也会走这里，弹窗会在用户只是打开文章时误打扰。
    }
  }

  /**
   * 打开播放器。
   * @param {string} id 文章 id
   * @param {{autoplay?:boolean, segIndex?:number, paraIndex?:number, panel?:boolean}} [opts]
   */
  function open(id, opts) {
    const o = opts || {};
    const article = TG.data.byId(id);
    if (!article) {
      TG.toast('这篇故事不在本地索引里', 'warn');
      return;
    }
    const same = String(P.articleId) === String(article.id) && P.segs.length > 0;

    if (!same) {
      stopSpeaker();
      stopTimer();
      P.article = article;
      P.articleId = String(article.id);
      const built = buildSegs(article);
      P.segs = built.segs;
      P.segIndex = U.num(o.segIndex) === null ? 0 : U.clamp(Number(o.segIndex), 0, Math.max(0, P.segs.length - 1));
      P.paraIdx = -1;
      reindex();
      loadPrefs();
      applyCaps();
      cacheSweep();
    } else if (U.num(o.segIndex) !== null) {
      P.segIndex = U.clamp(Number(o.segIndex), 0, P.segs.length - 1);
    }

    if (!P.segs.length) {
      TG.toast('这篇故事没有可朗读的正文', 'warn');
      return;
    }

    setMetadata(P.article);
    initMediaSession();
    setState(P.state === 'closed' ? 'idle' : P.state);
    syncMini();

    if (o.panel !== false) openPanel();

    const start = function () {
      // 主动点朗读：云端未配置 / 未就绪时明确提示，不进入 preparing、不假播。
      // 这里只在 autoplay（read-listen 入口）拦截，单纯打开文章不会触发。
      if (o.autoplay && !canReadAloud()) {
        warnCannotRead();
        setIdle();
        syncPanel();
        return;
      }
      if (o.autoplay) {
        const para = U.num(o.paraIndex);
        if (para !== null && para >= 0) {
          let idx = P.segs.findIndex(function (s) {
            return s.paraIndex === para;
          });
          if (idx >= 0) P.segIndex = idx;
        }
        playAt(P.segIndex, 0);
      } else {
        setIdle();
      }
      syncPanel();
    };

    // 探测还没回来：等它一次（本地代理通常 <150ms），避免第一段白跑一次 edge 失败
    if (!TG.env.ttsCaps && TG.env.probePromise) {
      TG.env.probePromise.then(function () {
        applyCaps();
        start();
      }, start);
    } else {
      start();
    }
  }

  /** 停止播放并关闭（释放 blob / 迷你条）。 */
  function close() {
    stopSpeaker();
    stopTimer();
    P.cache.forEach(function (item) {
      if (item && typeof item.url === 'string' && item.url.indexOf('blob:') === 0) {
        try {
          URL.revokeObjectURL(item.url);
        } catch (err) {
          /* ignore */
        }
      }
    });
    P.cache.clear();
    P.inflight.clear();
    P.token += 1;
    P.state = 'closed';
    P.segs = [];
    P.article = null;
    P.articleId = null;
    P.segIndex = 0;
    P.paraIdx = -1;
    P.timer = { kind: 'off', remain: 0, minutes: 0 };
    if (TG.reader) TG.reader.highlight(-1);
    if (panelOpen) closePanel();
    syncMini();
    syncMediaSession();
    emit();
  }

  /* ==========================================================================
   * 14. 交互注册（data-action 委托）
   * ========================================================================== */

  ui.on('mini-open', function () {
    openPanel();
  });

  ui.on('player-toggle', function () {
    if (P.state === 'error') {
      P.fail = {};
      playAt(P.segIndex, 0);
      return;
    }
    toggle();
  });

  ui.on('player-close', function () {
    close();
  });

  ui.on('player-prev', function () {
    prev();
  });

  ui.on('player-next', function () {
    next();
  });

  ui.on('player-panel-close', function () {
    closePanel();
  });

  ui.on('player-voice', function () {
    openSheet('voice');
  });

  ui.on('player-timer', function () {
    openSheet('timer');
  });

  ui.on('player-rate', function () {
    openSheet('rate');
  });

  ui.on('player-pick-voice', function (el) {
    const id = el.getAttribute('data-id');
    setVoice(id);
    openSheet('voice');
  });

  ui.on('player-pick-timer', function (el) {
    setTimer(el.getAttribute('data-kind') || 'off', el.getAttribute('data-min') || 0);
    const top = ui.stack.top();
    if (top && top.name === 'sheet') ui.stack.pop();
  });

  ui.on('player-pick-rate', function (el) {
    setRate(el.getAttribute('data-rate'));
    openSheet('rate');
  });

  ui.on('player-preview', function () {
    previewVoice();
  });

  /* 重新探测语音能力（首次进 App 时系统 TTS 可能还没初始化完） */
  ui.on('player-reprobe', function () {
    TG.toast('正在重新探测音色…');
    // 3.0.6：先让原生侧重置本地熔断/降级（:tts 停在 FAILED 时会被结束重建），再重新探能力。
    const reset = (TG.api && TG.api.ttsPreload) ? TG.api.ttsPreload() : Promise.resolve(null);
    Promise.resolve(reset).catch(function () { return null; }).then(function () {
      P.engineUnavailable = false;
      P.systemWarned = false;
      P.fail = {};
      const task = (TG.env.probe && TG.env.probe()) || Promise.resolve(null);
      return Promise.resolve(task);
    }).then(function () {
      applyCaps();
      openSheet('voice');
      const caps = TG.env.ttsCaps || {};
      const n = voicesOf().length;
      if (isCloudVoiceCaps(caps) || isLocalVoiceCaps(caps)) {
        TG.toast(n ? '已读到 ' + n + ' 个可用音色' : '语音服务已就绪，但未读到音色列表', n ? '' : 'warn');
      } else {
        TG.toast('音色不可用：请在音色面板粘贴小米 MiMo Key，或等离线语音包下载完成', 'warn');
      }
    });
  });

  /* 运行期配置小米 MiMo Key：只 POST 给本地 Kotlin 代理存 SharedPreferences，
   * 不进随包资产、不写 localStorage；保存成功即清空输入框，Key 绝不留在 DOM。 */
  ui.on('player-save-mimo-key', function () {
    const input = document.getElementById('tg-mimo-key');
    const key = input ? String(input.value || '').trim() : '';
    if (!key) { TG.toast('请先粘贴小米 MiMo API Key', 'warn'); return; }
    if (key.indexOf('sk-') !== 0) { TG.toast('Key 格式不正确，应以 sk- 开头', 'warn'); return; }
    TG.toast('正在保存并探测音色…');
    fetch('/api/tts/cloud/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'mimo', enabled: true, mimoApiKey: key, url: '', apiKey: '' })
    }).then(function (res) {
      if (!res.ok) throw new Error('config_failed');
      return res.json();
    }).then(function (body) {
      if (!body || body.ok !== true) throw new Error('config_failed');
      if (input) input.value = '';
      P.engineUnavailable = false;
      P.fail = {};
      const task = (TG.env.probe && TG.env.probe()) || Promise.resolve(null);
      return Promise.resolve(task);
    }).then(function () {
      applyCaps();
      openSheet('voice');
      const n = voicesOf().length;
      TG.toast(n ? '小米音色已启用（' + n + ' 个），可直接朗读' : 'Key 已保存，请点「重新探测音色」', n ? '' : 'warn');
    }).catch(function () {
      TG.toast('保存失败：请确认在 App 内打开后重试', 'warn');
    });
  });

  /* 进度条：drag 预览 + 松手 seek（input 事件不走点击委托） */
  function bindRange() {
    const el = ui.layer('player');
    if (!el) return;
    el.addEventListener('input', function (ev) {
      const target = ev.target;
      if (!target || !target.classList || !target.classList.contains('tg-player__range')) return;
      dragRatio = U.clamp(Number(target.value) / 1000, 0, 1);
      if (refs.cur) {
        const t = timeline();
        refs.cur.textContent = (t.unknown ? '≈' : '') + fmtTime(dragRatio * t.total);
      }
      if (P.state === 'playing' || P.state === 'preparing') setState('seeking');
    });
    el.addEventListener('change', function (ev) {
      const target = ev.target;
      if (!target || !target.classList || !target.classList.contains('tg-player__range')) return;
      const ratio = U.clamp(Number(target.value) / 1000, 0, 1);
      dragRatio = null;
      seekRatio(ratio, { resume: true });
    });
    // 抓手下拉关闭
    el.addEventListener('touchstart', function (ev) {
      const grab = ev.target && ev.target.classList && ev.target.classList.contains('tg-player__grab');
      grabbing = grab ? ev.touches[0].clientY : false;
    }, { passive: true });
    el.addEventListener('touchmove', function (ev) {
      if (grabbing === false || !grabbing) return;
      if (ev.touches[0].clientY - grabbing > 60) {
        grabbing = false;
        closePanel();
      }
    }, { passive: true });
    el.addEventListener('touchend', function () {
      grabbing = false;
    }, { passive: true });
  }

  /* 层关闭（返回键 / 点击 ⌄）时同步 panelOpen 标记 */
  TG.bus.on('tg:layer', function (payload) {
    if (!payload || payload.name !== 'player') return;
    if (!payload.open) {
      panelOpen = false;
      refs = {};
    }
  });

  /* 引擎能力变化（探测完成 / 网络恢复） */
  TG.bus.on('tg:env', function () {
    applyCaps();
  });

  /* 系统中断（来电 / 切后台）：转 paused，回前台不自动播（D15） */
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'hidden') return;
    if (P.state === 'playing') pause();
  });

  /* 页面卸载释放 blob */
  window.addEventListener('pagehide', function () {
    P.cache.forEach(function (item) {
      if (item && typeof item.url === 'string' && item.url.indexOf('blob:') === 0) {
        try {
          URL.revokeObjectURL(item.url);
        } catch (err) {
          /* ignore */
        }
      }
    });
  });

  /* ==========================================================================
   * 15. 对外接口
   * ========================================================================== */

  TG.player = {
    open: open,
    play: play,
    pause: pause,
    toggle: toggle,
    next: next,
    prev: prev,
    seekRatio: seekRatio,
    setVoice: setVoice,
    setRate: setRate,
    setTimer: setTimer,
    close: close,
    openPanel: openPanel,
    closePanel: closePanel,
    openSheet: openSheet,
    state: function () {
      return P.state;
    },
    isOpen: function () {
      return panelOpen;
    },
    current: function () {
      return P.articleId;
    },
    /** 调试/QA：只读快照。 */
    snapshot: function () {
      return {
        state: P.state,
        engine: P.engine,
        articleId: P.articleId,
        segIndex: P.segIndex,
        segCount: P.segs.length,
        paraIdx: P.paraIdx,
        voice: P.voice,
        rate: P.rate,
        timer: { kind: P.timer.kind, remain: P.timer.remain },
        cacheSize: P.cache.size,
        inflight: P.inflight.size,
        position: P.speaker ? Number(P.speaker.position) : null,
        segDur: P.segs[P.segIndex] ? P.segs[P.segIndex].dur : null,
        speakerKind: P.speaker ? P.speaker.kind : ''
      };
    }
  };

  /** 主播放器区域初始化（进度条拖拽需要一次性绑定）。 */
  function init() {
    bindRange();
    loadPrefs();
    if (navigator.mediaSession && typeof navigator.mediaSession.setActionHandler === 'function') {
      initMediaSession();
    }
  }

  TG.player.init = init;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window.TG = window.TG || {});
