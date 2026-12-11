/**
 * festival.js — 节日开场图框架。
 *
 * 职责：
 *   1. 启动时读取 data/festival.json 配置表，检测当前日期是否命中节日
 *   2. 命中时展示全屏开场图覆盖层 + CSS 动画（fade / zoom / slide）
 *   3. 点击任意处或等待数秒自动关闭，进入主界面；非节日不显示
 *   4. 素材留端口：image 为占位路径（加载失败自动回落到文字占位），
 *      农历节日（春节 / 端午 / 中秋 / 七夕）匹配为预留端口，后续扩展
 *
 * 约束：
 *   - 不修改既有文件（styles.css 等），专属样式以 <style> 内联注入
 *   - 开场图为动态全屏覆盖层，独立于 TG.ui.stack（不占用既有层位）
 *
 * 对外接口（挂在 TG.festival 上）：
 *   TG.festival.config()   读取当前配置表（含内置兜底配置）
 *   TG.festival.check()    检测当前日期命中的节日（不展示），无命中返回 null
 *   TG.festival.show(f)    展示指定节日（缺省为当前命中的节日）
 *   TG.festival.close()    关闭开场图
 *   TG.festival.init()     重新加载配置并按 autoShow 自动检测展示
 *
 * 调试开关：URL 带 ?festival=off 可跳过启动自动展示（QA 截图用）。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;

  const ANIMATIONS = ['fade', 'zoom', 'slide'];

  /* ==========================================================================
   * 专属样式（styles.css 由其他工程师维护，此处内联注入，避免改既有文件）
   * ========================================================================== */

  const CSS = [
    '.tg-festival {',
    '  position: absolute; inset: 0; z-index: 98;',
    '  display: flex; align-items: center; justify-content: center;',
    '  overflow: hidden; background: #0C0D0F; cursor: pointer;',
    '}',
    '.tg-festival__inner { position: relative; width: 100%; height: 100%; }',
    '.tg-festival__img {',
    '  position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover;',
    '}',
    '.tg-festival__veil {',
    '  position: absolute; inset: 0;',
    '  background: linear-gradient(to top, rgba(6, 7, 9, .88) 0%, rgba(6, 7, 9, .35) 45%, rgba(6, 7, 9, .1) 70%);',
    '}',
    '.tg-festival__ph {',
    '  position: absolute; inset: 0;',
    '  display: flex; align-items: center; justify-content: center;',
    '  background: radial-gradient(120% 80% at 50% 42%, #1B1E24 0%, #0C0D0F 72%);',
    '}',
    '.tg-festival__seal {',
    '  font-family: var(--serif); font-size: calc(128px * var(--ui-scale, 1)); font-weight: 600;',
    '  color: rgba(232, 226, 212, .82); text-shadow: 0 0 40px rgba(232, 226, 212, .25);',
    '}',
    '.tg-festival__name {',
    '  position: absolute; left: 0; right: 0; bottom: calc(18% + var(--sp-5));',
    '  text-align: center; font-family: var(--serif); font-size: calc(30px * var(--ui-scale, 1)); font-weight: 600;',
    '  letter-spacing: 8px; color: #F2EEE6; text-shadow: 0 2px 18px rgba(0, 0, 0, .6);',
    '}',
    '.tg-festival__sub {',
    '  position: absolute; left: 0; right: 0; bottom: calc(18% + var(--sp-2));',
    '  text-align: center; font-size: calc(12px * var(--ui-scale, 1)); letter-spacing: 2px;',
    '  color: rgba(232, 226, 212, .55);',
    '}',
    '.tg-festival--fade { animation: tgFestivalFade 600ms ease both; }',
    '.tg-festival--zoom { animation: tgFestivalZoom 700ms cubic-bezier(.22, .61, .36, 1) both; }',
    '.tg-festival--slide { animation: tgFestivalSlide 550ms ease both; }',
    '.tg-festival.is-leaving { animation: tgFestivalLeave 280ms ease forwards; }',
    '@keyframes tgFestivalFade { from { opacity: 0; } to { opacity: 1; } }',
    '@keyframes tgFestivalZoom {',
    '  from { opacity: 0; transform: scale(1.18); }',
    '  to { opacity: 1; transform: scale(1); }',
    '}',
    '@keyframes tgFestivalSlide {',
    '  from { opacity: 0; transform: translateY(40px); }',
    '  to { opacity: 1; transform: translateY(0); }',
    '}',
    '@keyframes tgFestivalLeave { from { opacity: 1; } to { opacity: 0; } }'
  ].join('\n');

  function injectCSS() {
    const style = document.createElement('style');
    style.setAttribute('data-module', 'festival');
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  /* ==========================================================================
   * 内置兜底配置（fetch festival.json 失败时使用，保证框架离线也能跑）
   * ========================================================================== */

  const DEFAULT_CONFIG = {
    version: '1.0.0-fallback',
    autoShow: true,
    autoCloseMs: 4000,
    festivals: [
      { id: 'yuandan', name: '元旦', date: '01-01', type: 'solar', image: 'assets/festival/yuandan.png', animation: 'fade' },
      { id: 'chunjie', name: '春节', date: '', type: 'lunar', lunar: { month: 1, day: 1 }, image: 'assets/festival/chunjie.png', animation: 'zoom' },
      { id: 'qingming', name: '清明', date: '04-04', dates: ['04-04', '04-05'], type: 'solar', image: 'assets/festival/qingming.png', animation: 'fade' },
      { id: 'duanwu', name: '端午', date: '', type: 'lunar', lunar: { month: 5, day: 5 }, image: 'assets/festival/duanwu.png', animation: 'slide' },
      { id: 'zhongqiu', name: '中秋', date: '', type: 'lunar', lunar: { month: 8, day: 15 }, image: 'assets/festival/zhongqiu.png', animation: 'fade' },
      { id: 'qixi', name: '七夕', date: '', type: 'lunar', lunar: { month: 7, day: 7 }, image: 'assets/festival/qixi.png', animation: 'zoom' },
      { id: 'wanshengjie', name: '万圣节', date: '10-31', type: 'solar', image: 'assets/festival/wanshengjie.png', animation: 'fade' }
    ]
  };

  /* ==========================================================================
   * 配置装载
   * ========================================================================== */

  let config = null;
  let configPromise = null;

  /** 归一化配置：补默认值、过滤非法项。 */
  function normalize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const list = Array.isArray(src.festivals) ? src.festivals : [];
    const festivals = list.map(function (f, i) {
      const item = f && typeof f === 'object' ? f : {};
      const lunar = item.lunar && typeof item.lunar === 'object' ? item.lunar : null;
      return {
        id: String(item.id || 'festival-' + (i + 1)),
        name: String(item.name || '节日'),
        date: String(item.date == null ? '' : item.date),
        dates: Array.isArray(item.dates) ? item.dates.map(String) : [],
        type: String(item.type || 'solar').toLowerCase(),
        lunar: lunar ? { month: U.num(lunar.month), day: U.num(lunar.day) } : null,
        image: String(item.image || ''),
        animation: ANIMATIONS.indexOf(item.animation) >= 0 ? item.animation : 'fade',
        enabled: item.enabled !== false,
        note: String(item.note || '')
      };
    }).filter(function (f) {
      return !!f.id && !!f.name;
    });
    return {
      version: String(src.version || ''),
      enabled: src.enabled !== false,
      autoShow: src.autoShow !== false,
      autoCloseMs: U.num(src.autoCloseMs) || 4000,
      festivals: festivals
    };
  }

  /**
   * 加载 data/festival.json；网络 / 解析失败时回落内置默认配置。
   * @returns {Promise<Object>} 归一化后的配置
   */
  function loadConfig() {
    if (configPromise) return configPromise;
    configPromise = fetch('data/festival.json', { cache: 'no-store' })
      .then(function (res) {
        if (!res || !res.ok) throw new Error('HTTP ' + ((res && res.status) || 0));
        return res.json();
      })
      .then(function (raw) {
        config = normalize(raw);
        return config;
      })
      .catch(function (err) {
        console.warn('[TG.festival] 配置加载失败，使用内置默认配置：', err);
        config = normalize(DEFAULT_CONFIG);
        return config;
      });
    return configPromise;
  }

  /* ==========================================================================
   * 日期匹配
   * ========================================================================== */

  /**
   * 把日期串归一成 "MM-DD"：支持 "MM-DD" 与 "YYYY-MM-DD" 两种写法。
   * @param {string} str
   * @returns {string}
   */
  function mdOf(str) {
    const parts = String(str || '').split('-');
    if (parts.length >= 3) return U.pad2(parts[1]) + '-' + U.pad2(parts[2]);
    if (parts.length === 2) return parts[0] + '-' + parts[1];
    return '';
  }

  /**
   * 检测指定日期命中的节日。
   * 公历：比对 date / dates 的 "MM-DD"；
   * 农历：预留端口，当前不匹配（type=lunar 的条目仅作配置占位）。
   * @param {Date|number} [now]
   * @returns {Object|null} 命中的节日项（引用配置表内的对象）
   */
  function matchFestival(now) {
    const list = (config && config.festivals) || [];
    const d = now instanceof Date ? now : new Date(now || Date.now());
    if (!Number.isFinite(d.getTime())) return null;
    const md = U.pad2(d.getMonth() + 1) + '-' + U.pad2(d.getDate());
    for (let i = 0; i < list.length; i += 1) {
      const f = list[i];
      if (!f.enabled) continue;
      if (f.type === 'lunar') continue; // 农历匹配为预留端口，后续扩展
      const dates = f.dates.length ? f.dates.slice() : [f.date];
      for (let j = 0; j < dates.length; j += 1) {
        if (mdOf(dates[j]) === md) return f;
      }
    }
    return null;
  }

  /** 当前日期命中的节日（不展示）。 */
  function check() {
    return matchFestival(new Date());
  }

  /* ==========================================================================
   * 开场图展示
   * ========================================================================== */

  let overlayEl = null;
  let current = null;
  let autoTimer = 0;

  /** 图片加载失败时，把 img 换成文字占位。 */
  function swapToPlaceholder(el, festival) {
    const img = el.querySelector('.tg-festival__img');
    if (!img) return;
    const ph = document.createElement('div');
    ph.className = 'tg-festival__ph';
    ph.innerHTML = '<span class="tg-festival__seal">' + esc(U.firstChar(festival.name)) + '</span>';
    img.parentNode.insertBefore(ph, img);
    if (img.parentNode) img.parentNode.removeChild(img);
  }

  /**
   * 展示开场图。
   * @param {Object} [festival] 缺省取当前日期命中的节日；无命中返回 null
   * @returns {Object|null} 实际展示的节日项
   */
  function show(festival) {
    const f = festival || matchFestival(new Date());
    if (!f || !config || config.enabled === false) return null;
    if (overlayEl) close(true);
    current = f;

    const el = document.createElement('div');
    const anim = f.animation || 'fade';
    el.className = 'tg-festival tg-festival--' + anim + ' is-open';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', f.name + '开场');
    el.setAttribute('data-id', f.id);

    const img = f.image ? String(f.image) : '';
    el.innerHTML =
      '<div class="tg-festival__inner">' +
      (img ? '<img class="tg-festival__img" src="' + esc(img) + '" alt="' + esc(f.name) + ' 开场图" loading="eager" decoding="async" data-ph="' + esc(U.firstChar(f.name)) + '">' : '') +
      '<div class="tg-festival__veil"></div>' +
      (img ? '' : '<div class="tg-festival__ph"><span class="tg-festival__seal">' + esc(U.firstChar(f.name)) + '</span></div>') +
      '<div class="tg-festival__name">' + esc(f.name) + '</div>' +
      '<div class="tg-festival__sub">轻触任意处进入</div>' +
      '</div>';

    // 图片加载失败 → 回落文字占位（绝不出现破图）
    const imgEl = el.querySelector('.tg-festival__img');
    if (imgEl) {
      imgEl.addEventListener('error', function () {
        swapToPlaceholder(el, f);
      });
    }

    // 点击或等待数秒后自动关闭
    el.addEventListener('click', function () {
      close();
    });

    overlayEl = el;
    const app = document.getElementById('app');
    if (app) app.appendChild(el);

    clearTimeout(autoTimer);
    autoTimer = setTimeout(function () {
      close();
    }, config.autoCloseMs || 4000);

    TG.bus.emit('tg:festival', { id: f.id, name: f.name, open: true });
    return f;
  }

  /**
   * 关闭开场图（带淡出动画）。
   * @param {boolean} [immediate] 内部替换场景时跳过动画
   */
  function close(immediate) {
    if (!overlayEl) return;
    const el = overlayEl;
    overlayEl = null;
    current = null;
    clearTimeout(autoTimer);
    TG.bus.emit('tg:festival', { id: '', name: '', open: false });
    if (immediate) {
      if (el.parentNode) el.parentNode.removeChild(el);
      return;
    }
    el.classList.add('is-leaving');
    const done = function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    };
    el.addEventListener('animationend', done, { once: true });
    setTimeout(done, 420); // 动画兜底，防止 animationend 不触发
  }

  /* ==========================================================================
   * 启动检测 & 调试开关
   * ========================================================================== */

  /** URL 调试参数：?festival=off 跳过启动自动展示。 */
  function festivalParamOff() {
    try {
      const q = new URLSearchParams(window.location.search);
      return q.get('festival') === 'off' || q.get('festival') === '0';
    } catch (err) {
      return false;
    }
  }

  /**
   * 初始化：注入样式 → 加载配置 → 检测并自动展示。
   * 幂等：重复调用会重新加载配置；已展示时先关旧的再按新配置检测。
   */
  function init() {
    injectCSS();
    loadConfig().then(function (cfg) {
      if (!cfg || cfg.enabled === false || festivalParamOff()) return;
      U.raf(function () {
        const f = check();
        if (f) show(f);
      });
    });
  }

  // 物理返回键 / 浏览器 back：开场图开着时先关图，不进入 App 导航逻辑
  window.addEventListener('popstate', function () {
    if (overlayEl) close();
  });

  /* ==========================================================================
   * 导出
   * ========================================================================== */

  TG.festival = {
    /** 当前生效的配置表（含内置兜底）。 */
    config: function () {
      return config;
    },
    /** 检测当前日期命中的节日（不展示），无命中返回 null。 */
    check: check,
    /** 日期匹配（内部实现，暴露给测试 / 调试）。 */
    match: matchFestival,
    /** 展示开场图（缺省取当前命中的节日）。 */
    show: show,
    /** 关闭开场图。 */
    close: close,
    /** 重新加载配置并按 autoShow 自动检测展示。 */
    init: init
  };

  // App 启动即检测：脚本在 app.js 之前加载，DOM 就绪后立即执行
  init();
})(window.TG = window.TG || {});
