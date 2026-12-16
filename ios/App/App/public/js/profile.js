/**
 * profile.js — 「我的」Tab：个人主页背景、账号区（头衔/等级/认证/徽章/简介）、
 *             签到 & 积分面板、功能宫格、设置组。
 *
 * 签到面板严格渲染 missionVM 的诚实降级分支：
 *   未登录 → 登录引导
 *   从未成功 → 三个数字显示 —（禁止用 0 冒充）
 *   credit/day/money 未知 → 单项显示 —
 *   signed 三态 true/false/null → 按钮文案与禁用态不同
 *   stale → 保留旧值 + 琥珀色徽标 + 「离线数据 · 更新于 hh:mm」
 *   expired（>24h）→ 只显示「联网后查看」
 *   离线 → 按钮禁用「离线，无法签到」
 *
 * 个人主页背景图（cover）与资料同步展示：
 *   · cover 登录后取自站点，在 screen-me 顶部渲染，底部 linear-gradient
 *     透明淡出，自然过渡到页面背景色，融入页面内容
 *   · 背景图样式全部由本文件动态注入 <style id="tg-mecover-style">
 *     （tg-mecover-* 前缀），不改动 styles.css，避免与并行改动冲突
 *   · 图片加载失败 → 移除图片，降级为默认渐变背景；登出 / 无 cover → 隐藏
 *   · desc / user_title / verify / b2zy_badges / lv 从登录响应读取，
 *     字段缺失时回源 getUserInfo 补齐，持久化到 localStorage（tg_profile）
 *   · 登录 / 登出通过 TG.bus 的 tg:session 事件驱动，动态更新背景与资料
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  /** 前端构建标记（index.html 硬编码 meta），用于在「我的」页确认加载的是新版资源。 */
  function assetBuild() {
    const el = document.querySelector('meta[name="tg-asset-build"]');
    return el ? String(el.getAttribute('content') || '').trim() : '';
  }

  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  let root = null;
  /** 同一登录会话内只自动拉一次转生码；手动点击不受限。 */
  let rebirthAutoRequested = false;
  let rebirthBusy = false;
  /** 已取到的转生码；重绘账号区时复用，避免刷新页面后又显示「—」。 */
  let rebirthCode = '';
  /** 取不到当前值时的提示文案（重绘时复用；空串表示还没请求过）。 */
  let rebirthHint = '';

  /* ==========================================================================
   * 个人主页背景图样式（动态注入，避免与 styles.css 并行改动冲突）
   * ========================================================================== */

  const COVER_STYLE_ID = 'tg-mecover-style';
  let coverStyleInjected = false;

  /** 注入背景图与资料徽章的全部样式（幂等，只注入一次）。 */
  function injectCoverStyle() {
    if (coverStyleInjected) return;
    coverStyleInjected = true;
    const style = document.createElement('style');
    style.id = COVER_STYLE_ID;
    style.textContent = [
      /* ---- 个人主页背景图：顶部清晰，底部渐变透明淡出融入页面 ---- */
      '.tg-mecover {',
      '  position: relative;',
      '  /* 撑满 screen 两侧的 var(--gutter)，实现全宽背景 */',
      '  margin-left: calc(-1 * var(--gutter));',
      '  margin-right: calc(-1 * var(--gutter));',
      '  margin-bottom: var(--sp-4);',
      /* 按图片原始比例展示（旧版写死 220px，竖图会被裁掉大半） */
      '  max-height: 56vh;',
      '  overflow: hidden;',
      '  background: var(--bg);',
      '  pointer-events: none;',
      '}',
      /* 抵消 .tg-screen.is-active > *:first-child 的上边距，让背景贴顶 */
      '.tg-screen.is-active > .tg-mecover { margin-top: 0; }',
      '.tg-mecover__img {',
      '  display: block;',
      '  width: 100%; height: auto;',
      '  opacity: 0;',
      '  transition: opacity 320ms ease;',
      '}',
      '.tg-mecover__img.is-loaded { opacity: 1; }',
      /* 底部渐变：图片底向页面背景色淡出（--bg 随主题继承，暗/日间自适应） */
      '.tg-mecover__fade {',
      '  position: absolute;',
      '  left: 0; right: 0; bottom: 0;',
      '  height: 62%;',
      '  background: linear-gradient(to bottom, transparent, var(--bg));',
      '  pointer-events: none;',
      '}',
      /* 加载失败的降级：默认渐变背景（不显示破图） */
      '.tg-mecover.is-fallback {',
      '  min-height: 180px;',
      '  background: linear-gradient(to bottom, var(--surface-3), var(--bg));',
      '}',
      /* ---- 账号区：头衔 / 等级 / 认证 / 徽章 / 简介 ---- */
      '.tg-account__head {',
      '  display: flex;',
      '  align-items: center;',
      '  flex-wrap: wrap;',
      '  gap: 6px;',
      '}',
      '.tg-account__head .tg-account__name {',
      '  flex: 1 1 auto;',
      '  min-width: 0;',
      '}',
      '.tg-account__badges {',
      '  display: flex;',
      '  align-items: center;',
      '  flex-wrap: wrap;',
      '  gap: 6px;',
      '}',
      '.tg-badge {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  height: 20px;',
      '  padding: 0 8px;',
      '  border-radius: 10px;',
      '  font-size: calc(11px * var(--ui-scale, 1));',
      '  font-weight: 600;',
      '  line-height: 1;',
      '  white-space: nowrap;',
      '  color: var(--text-2);',
      '  background: var(--surface-2);',
      '  border: 1px solid var(--line-strong);',
      '}',
      '.tg-badge--lv {',
      '  border-color: transparent;',
      '  font-family: var(--serif);',
      '}',
      // 18 档取色真源：docs/site-badge-colors.md §3（站点 b2-lv0..b2-lv17，逐色不改）
      '.tg-badge--lv[data-level="0"]{background:#E7C6D8;color:#4D2638}',
      '.tg-badge--lv[data-level="1"]{background:#D8BFD8;color:#5D3A5D}',
      '.tg-badge--lv[data-level="2"]{background:#008B8B;color:#FFFFFF}',
      '.tg-badge--lv[data-level="3"]{background:#7FFFAA;color:#1F5C3A}',
      '.tg-badge--lv[data-level="4"]{background:#ADFF2F;color:#355A00}',
      '.tg-badge--lv[data-level="5"]{background:#556B2F;color:#FFFFFF}',
      '.tg-badge--lv[data-level="6"]{background:#FFFF00;color:#5A4A00}',
      '.tg-badge--lv[data-level="7"]{background:#FFD700;color:#5A4200}',
      '.tg-badge--lv[data-level="8"]{background:#8B4513;color:#FFFFFF}',
      '.tg-badge--lv[data-level="9"]{background:#FF4500;color:#FFFFFF}',
      '.tg-badge--lv[data-level="10"]{background:#FF0000;color:#FFFFFF}',
      '.tg-badge--lv[data-level="11"]{background:#006400;color:#FFFFFF}',
      '.tg-badge--lv[data-level="12"]{background:#20B2AA;color:#003F3C}',
      '.tg-badge--lv[data-level="13"]{background:#AFEEEE;color:#14515A}',
      '.tg-badge--lv[data-level="14"]{background:#4169E1;color:#FFFFFF}',
      '.tg-badge--lv[data-level="15"]{background:#8A2BE2;color:#FFFFFF}',
      '.tg-badge--lv[data-level="16"]{background:#FF69B4;color:#5C1738}',
      '.tg-badge--lv[data-level="17"]{background:#8F1D18;color:#FFFFFF}',
      '.tg-app:not(.light) .tg-badge--lv[data-level="0"],.tg-app:not(.light) .tg-badge--lv[data-level="1"],.tg-app:not(.light) .tg-badge--lv[data-level="3"],.tg-app:not(.light) .tg-badge--lv[data-level="4"],.tg-app:not(.light) .tg-badge--lv[data-level="6"],.tg-app:not(.light) .tg-badge--lv[data-level="7"],.tg-app:not(.light) .tg-badge--lv[data-level="13"],.tg-app:not(.light) .tg-badge--lv[data-level="16"]{filter:brightness(.72)}',
      '.tg-badge--verify {',
      '  color: #000000;',
      '  background: transparent;',
      '  border-color: transparent;',
      '}',
      '.tg-badge--title {',
      '  color: rgba(0, 0, 0, .31);',
      '  background: transparent;',
      '  border-color: transparent;',
      '}',
      '.tg-app:not(.light) .tg-badge--verify{color:#E4E6EB}',
      '.tg-app:not(.light) .tg-badge--title{color:rgba(255,255,255,.55)}',
      '.tg-badge--b2zy {',
      '  color: var(--text-2);',
      '  background: var(--surface-2);',
      '  border-color: var(--line-strong);',
      '}',
      // 站点 authorTags（如「黑客松」）用站点自带颜色，文字固定白色，
      // 与用户主页 .b2zy-tag-pill 的观感一致。
      '.tg-badge--tag {',
      '  color: #FFFFFF;',
      '  border-color: transparent;',
      '}',
      '.tg-account__desc {',
      '  margin-top: var(--sp-1);',
      '  font-size: calc(12px * var(--ui-scale, 1));',
      '  line-height: 1.45;',
      '  color: var(--text-2);',
      '}',
      '.tg-account__desc.is-clamp {',
      '  display: -webkit-box;',
      '  -webkit-box-orient: vertical;',
      '  -webkit-line-clamp: 2;',
      '  overflow: hidden;',
      '}'
    ].join('\n');
    document.head.appendChild(style);
  }

  /* ==========================================================================
   * 个人主页背景图
   * ========================================================================== */

  let coverSrc = '';    // 当前 DOM 中 img 的 src（用于同图重渲染时避免闪烁重载）
  let coverLoaded = false; // 当前 src 是否已加载成功

  /**
   * 背景图宿主 HTML。未登录 / 无 cover 时不渲染（登出即清除）。
   * @returns {string}
   */
  function coverHostHTML() {
    const session = TG.state.get('session');
    if (!session || !session.ok) return '';
    const user = session.user || {};
    const src = String(user.cover || '');
    if (!src) return '';
    return '<div class="tg-mecover" data-ref="mecover" aria-hidden="true">' +
      '<img class="tg-mecover__img" src="' + esc(src) + '" alt="" decoding="async" data-cover-src="' + esc(src) + '">' +
      '<div class="tg-mecover__fade"></div>' +
      '</div>';
  }

  /**
   * 渲染后挂接背景图：加载成功淡入，失败降级为默认渐变，登出隐藏。
   * 同 URL 且此前加载成功时直接恢复显示，避免重复渲染触发重载闪烁。
   */
  function applyCover() {
    if (!root) return;
    const host = root.querySelector('[data-ref="mecover"]');
    const session = TG.state.get('session');
    const user = session && session.ok && session.user ? session.user : {};
    const src = String(user.cover || '');

    // 未登录 / 无 cover → 隐藏并清空状态（登出清除背景图）
    if (!session || !session.ok || !src) {
      if (host) host.hidden = true;
      coverSrc = '';
      coverLoaded = false;
      return;
    }
    if (!host) return;
    host.hidden = false;

    // 同一张图此前已加载成功：直接恢复显示，无需重新挂载监听
    if (coverSrc === src && coverLoaded) {
      const img = host.querySelector('img.tg-mecover__img');
      if (img) img.classList.add('is-loaded');
      return;
    }

    const img = host.querySelector('img.tg-mecover__img');
    if (!img) return;

    coverSrc = src;
    host.classList.remove('is-fallback');

    function onLoad() {
      coverLoaded = true;
      img.classList.add('is-loaded');
    }
    function onError() {
      // 降级：移除破图，显示默认渐变背景；允许下次渲染重试
      coverLoaded = false;
      coverSrc = '';
      img.remove();
      host.classList.add('is-fallback');
    }
    img.addEventListener('load', onLoad, { once: true });
    img.addEventListener('error', onError, { once: true });
    // 缓存图：元素插入后 complete 已为 true，load 事件可能不再触发
    if (img.complete) {
      if (img.naturalWidth > 0) onLoad();
      else onError();
    }
  }

  /* ==========================================================================
   * 资料同步：desc / user_title / verify / b2zy_badges / lv
   * ========================================================================== */

  const PROFILE_KEY = 'profile';
  /** 站点 authorTags（个人主页的特殊勋章），本地缓存键。 */
  const TAGS_KEY = 'profile_special_tags';
  let profileFetching = null;
  /** 每次登录会话只回源同步一次身份资料，避免切 Tab 反复打接口。 */
  let profileSynced = false;
  /** 特殊勋章（authorTags）及其拉取状态。 */
  let specialTags = [];
  let tagsFetching = null;
  let tagsSynced = false;

  /**
   * 从站点 payload 中尽力提取用户资料对象。
   * getUserInfo 的 data 可能直接是用户对象，或嵌套在 user / user_data / data 下。
   * @param {*} payload
   * @returns {Object}
   */
  function profileSourceOf(payload) {
    if (!payload || typeof payload !== 'object') return {};
    if (payload.user && typeof payload.user === 'object') return payload.user;
    if (payload.user_data && typeof payload.user_data === 'object') return payload.user_data;
    if (payload.data && typeof payload.data === 'object') return payload.data;
    return payload;
  }

  /**
   * 站点 b2zy_badges 有两种真实形态，必须都认：
   *   · /api/login 下发的已经是名称数组：['个人认证']
   *   · getUserInfo.user_data 下发的却是对象：{personal:{name:'个人认证',display:'…'}}
   * 旧实现只收数组，回源时把勋章洗成 []，真机就出现「勋章没同步」。
   * @param {*} value
   * @returns {Array<string>}
   */
  function badgeNames(value) {
    const list = Array.isArray(value)
      ? value
      : (value && typeof value === 'object' ? Object.keys(value).map(function (key) { return value[key]; }) : []);
    const out = [];
    list.forEach(function (item) {
      let label = '';
      if (typeof item === 'string') label = item;
      else if (item && typeof item === 'object') {
        label = String(item.name || item.title || item.label || item.text || '');
      }
      label = label.trim();
      if (label && out.indexOf(label) < 0) out.push(label);
    });
    return out;
  }

  /**
   * 站点个人主页的 authorTags 是独立于认证/等级的特殊勋章
   * （真实账号实测：{key:'dati',name:'黑客松',color:'#030303',desc:'发现论坛较严重 BUG 并反馈'}）。
   * 登录响应与 getUserInfo 都不下发该字段，只能从已存在的 /api/author/<user_code> 取。
   * @param {*} value
   * @returns {Array<{name:string,color:string,desc:string}>}
   */
  function normalizeTags(value) {
    const list = Array.isArray(value)
      ? value
      : (value && typeof value === 'object' ? Object.keys(value).map(function (key) { return value[key]; }) : []);
    const out = [];
    list.forEach(function (item) {
      let name = '';
      let color = '';
      let desc = '';
      if (typeof item === 'string') name = item;
      else if (item && typeof item === 'object') {
        name = String(item.name || item.title || item.label || '');
        color = String(item.color || '');
        desc = String(item.desc || item.description || '');
      }
      name = name.trim();
      if (!name || out.some(function (tag) { return tag.name === name; })) return;
      // 站点颜色只允许 #RRGGBB / #RGB，杜绝把任意字符串拼进 style。
      out.push({
        name: name,
        color: /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(color) ? color : '',
        desc: desc
      });
    });
    return out;
  }

  /** 从本地缓存恢复特殊勋章，离线也能先渲染已有值。 */
  function restoreSpecialTags() {
    if (specialTags.length) return;
    specialTags = normalizeTags(TG.store.get(TAGS_KEY, []));
  }

  /**
   * 回源用户主页身份接口，补齐 authorTags 特殊勋章。
   * 该接口是站点公开数据、无需登录令牌；已同步或正在拉取时直接复用。
   */
  function fetchSpecialTags() {
    const session = TG.state.get('session');
    if (!session || !session.ok || !session.user) return Promise.resolve();
    if (TG.state.get('demo')) return Promise.resolve();
    if (tagsSynced || tagsFetching) return tagsFetching || Promise.resolve();
    const code = String(session.user.user_code || session.user.code || session.user.id || '').trim();
    if (!code) return Promise.resolve();
    tagsFetching = TG.api.get('/api/author/' + encodeURIComponent(code)).then(function (env) {
      tagsFetching = null;
      if (!env || !env.ok || !env.data || !env.data.identity) return;
      const identity = env.data.identity;
      specialTags = normalizeTags(identity.tags);
      TG.store.set(TAGS_KEY, specialTags);
      tagsSynced = true;
      update();
    }).catch(function () {
      tagsFetching = null;
    });
    return tagsFetching;
  }

  /**
   * 等级 = 名称 + 编号（站点真源 lv.lv.name / b2-lvN，或 lv.lv = 'lv1' 字符串）。
   * 兼容：数字、'lvN' 字符串、{lv:N,name}、{lv:{lv:'lvN',name}}。
   * 旧实现只做 Number('lv1') → null，导致登录响应有等级却渲染不出等级勋章。
   * 缺名称时不自造，只显示 lvN；缺编号时返回 null，不显示 0。
   */
  function levelNumber(value) {
    if (typeof value === 'string') {
      const match = /^\s*lv\s*[-_]?\s*(\d+)\s*$/i.exec(value);
      return match ? U.num(match[1]) : U.num(value);
    }
    return U.num(value);
  }

  function readLv(raw) {
    if (raw === null || raw === undefined) return { level: null, name: '' };
    if (typeof raw === 'object') {
      const nested = (raw.lv && typeof raw.lv === 'object') ? raw.lv : raw;
      const candidate = raw.level !== undefined ? raw.level
        : (nested.level !== undefined ? nested.level : nested.lv);
      return { level: levelNumber(candidate), name: String(nested.name || raw.name || '') };
    }
    return { level: levelNumber(raw), name: '' };
  }

  function normalizeProfile(src) {
    const s = src || {};
    return {
      cover: String(s.cover || ''),
      desc: String(s.desc || '').trim(),
      user_title: String(s.user_title || ''),
      verify: s.verify === undefined ? undefined : s.verify,
      b2zy_badges: badgeNames(s.b2zy_badges),
      lv: readLv(s.lv)
    };
  }

  /** 当前会话资料（session.user 直接字段，兼容嵌套 user_data）。 */
  function sessionProfile() {
    const session = TG.state.get('session');
    const src = session && session.ok && session.user ? profileSourceOf(session.user) : {};
    return normalizeProfile(src);
  }

  /**
   * 站点部分账号的 display_name 实际存的是 uid / 机器生成串（真机站点数据实测：
   * "fef4ffa6"、"z5904"、"5914" 等），直接当昵称显示就成了「我的页显示 uid」。
   * 这里只识别明显的机器值；真实昵称即使看起来奇怪也不会被改写。
   * @param {*} value
   * @returns {boolean}
   */
  function uidLikeName(value) {
    const s = String(value == null ? '' : value).trim();
    if (!s) return true;
    if (/^\d{4,}$/.test(s)) return true;
    if (/^[0-9a-f]{8,}$/i.test(s)) return true;
    if (/^(?:user|uid)[_\-]?\d+$/i.test(s)) return true;
    return false;
  }

  /**
   * 从站点真实资料里挑昵称：昵称优先于 display_name，再退回 nicename / 登录名。
   * 只使用站点返回的字段，不造名字；全是机器值时取原值，交给站点数据负责。
   * @param {Object} src 站点用户资料（session.user 或 getUserInfo.user_data）
   * @returns {string}
   */
  function profileName(src) {
    const s = src || {};
    const candidates = [s.nickname, s.display_name, s.name, s.user_nicename, s.user_login];
    for (let i = 0; i < candidates.length; i += 1) {
      const v = String(candidates[i] == null ? '' : candidates[i]).trim();
      if (v && !uidLikeName(v)) return v;
    }
    for (let i = 0; i < candidates.length; i += 1) {
      const v = String(candidates[i] == null ? '' : candidates[i]).trim();
      if (v) return v;
    }
    return '';
  }

  /** 账号区显示名：登录态用站点真实昵称，未登录给固定文案。 */
  function displayName(user) {
    return profileName(user) || '夜行客';
  }

  /**
   * 合并展示用资料：登录响应字段优先，localStorage 缓存补齐缺失字段
   * （其他工程师尚未完成 /api/login 扩展时，用上次 getUserInfo 的缓存顶上）。
   * @returns {Object}
   */
  function mergedProfile() {
    const p = sessionProfile();
    restoreSpecialTags();
    p.specialTags = specialTags.slice();
    const saved = TG.store.get(PROFILE_KEY, null);
    if (saved && typeof saved === 'object') {
      const fields = normalizeProfile(saved);
      ['cover', 'desc', 'user_title', 'verify', 'b2zy_badges', 'lv'].forEach(function (key) {
        const empty = p[key] === undefined || p[key] === null || p[key] === '' ||
          (Array.isArray(p[key]) && p[key].length === 0) ||
          (key === 'lv' && (!p.lv || p.lv.level === null));
        if (empty && fields[key] !== undefined && fields[key] !== null &&
          fields[key] !== '' && !(Array.isArray(fields[key]) && fields[key].length === 0)) {
          p[key] = fields[key];
        }
      });
    }
    return p;
  }

  function persistProfile(fields) {
    TG.store.set(PROFILE_KEY, fields);
  }

  function clearPersistedProfile() {
    TG.store.del(PROFILE_KEY);
    TG.store.del(TAGS_KEY);
    specialTags = [];
    tagsSynced = false;
    tagsFetching = null;
  }

  /**
   * 登录响应是否带齐身份认证字段。
   * 旧实现只要 cover / desc / verify 任一字段存在就判定「齐全」，于是旧会话里
   * 缺 user_title / b2zy_badges / lv 时永远不回源，真机勋章一直不显示。
   * 这里按徽章真正依赖的四个字段判定，任一缺失都回源补齐。
   */
  function profileComplete() {
    const session = TG.state.get('session');
    const src = session && session.ok && session.user ? profileSourceOf(session.user) : {};
    if (uidLikeName(profileName(src))) return false;
    const p = normalizeProfile(src);
    return !!(p.user_title && p.verify !== undefined && p.verify !== null &&
      p.b2zy_badges.length && p.lv.level !== null);
  }

  /**
   * 回源 getUserInfo 拉取完整资料，合并进 session.user 并持久化。
   * 成功后直接重绘（不广播 tg:session，避免触发 app.js 重复拉取签到）。
   */
  function fetchProfile() {
    const session = TG.state.get('session');
    if (!session || !session.ok) return Promise.resolve();
    if (TG.state.get('demo')) return Promise.resolve();
    if (!TG.env.online() || !TG.env.proxyOk) return Promise.resolve();
    // 任何资料刷新都顺带确保特殊勋章已同步（内部有去重）。
    fetchSpecialTags();
    if (profileFetching) return profileFetching;

    profileFetching = TG.api.call('getUserInfo', {}).then(function (env) {
      profileFetching = null;
      if (!env || !env.ok || !env.data) return;
      const src = profileSourceOf(env.data);
      const fields = normalizeProfile(src);
      const cur = TG.state.get('session');
      if (!cur || !cur.ok) return;
      const user = Object.assign({}, cur.user || {}, fields);
      // 登录响应里的 name 可能就是 uid；getUserInfo 的 nickname/display_name 才是
      // 站点真实昵称，回源时一并纠正（无更优值则保留原值，绝不编造）。
      const realName = profileName(src);
      if (realName) user.name = realName;
      TG.state.set({
        session: { ok: true, user: user, expiresAt: cur.expiresAt || '' }
      });
      persistProfile(fields);
      profileSynced = true;
      update();
    }).catch(function () {
      profileFetching = null;
    });
    return profileFetching;
  }

  /** 每次登录会话最多回源一次；字段齐全则直接用登录响应。 */
  function fetchProfileIfNeeded() {
    if (profileSynced || profileComplete()) {
      // 特殊勋章不在登录响应/getUserInfo 里，必须单独从用户主页身份接口取。
      fetchSpecialTags();
      return;
    }
    fetchProfile();
  }

  /* ==========================================================================
   * 资料展示：头衔 / 等级 / 认证 / 徽章 / 简介
   * ========================================================================== */

  /**
   * 认证状态 → 文案。布尔 / 数字 / 字符串 / 对象都能解析；解析不出给空串。
   * @param {*} verify
   * @returns {string}
   */
  function verifyText(verify) {
    if (verify === true || verify === 1 || verify === '1' || verify === 'true') return '已认证';
    if (verify === false || verify === 0 || verify === '0' || verify === 'false' ||
      verify === null || verify === undefined) return '';
    if (typeof verify === 'string') {
      if (/认证|已实名|verified/i.test(verify)) return verify;
      return '';
    }
    if (typeof verify === 'object') {
      const named = String(verify.name || verify.title || verify.label || '');
      const flag = verify.verified !== undefined ? verify.verified : verify.ok;
      if (flag === true || flag === 1 || flag === '1') return named || '已认证';
      if (flag === false || flag === 0 || flag === '0') return '';
      return named;
    }
    return '';
  }

  /**
   * 徽章行：lv（等级）→ 认证 → 头衔 → b2zy 徽章 → authorTags 特殊勋章。
   * 字段缺失自动跳过；同名徽章只保留一枚，避免认证与个人徽章重复。
   * @param {Object} p 归一化资料
   * @returns {string}
   */
  function badgesHTML(p) {
    const parts = [];
    const labels = [];
    function addBadge(cls, label, attrs, title) {
      const text = String(label == null ? '' : label).trim();
      if (!text || labels.indexOf(text) >= 0) return;
      labels.push(text);
      parts.push('<span class="tg-badge ' + cls + '"' + (attrs || '') +
        (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>');
    }
    if (p.lv && p.lv.level !== null) {
      const n = Math.max(0, Math.min(17, p.lv.level));
      const label = (p.lv.name ? p.lv.name + ' ' : '') + 'lv' + n;
      addBadge('tg-badge--lv', label, ' data-level="' + n + '"', '');
    }
    addBadge('tg-badge--verify', verifyText(p.verify), '', '');
    addBadge('tg-badge--title', p.user_title, '', '');
    (p.b2zy_badges || []).forEach(function (b) {
      let label = '';
      if (typeof b === 'string') label = b;
      else if (b && typeof b === 'object') {
        label = String(b.name || b.title || b.label || b.text || '');
      }
      addBadge('tg-badge--b2zy', label, '', '');
    });
    // 个人主页 authorTags：站点给颜色与悬浮说明，都是真实数据，不自造文案。
    (p.specialTags || []).forEach(function (tag) {
      if (!tag || !tag.name) return;
      addBadge('tg-badge--tag', tag.name,
        tag.color ? ' style="background:' + tag.color + '"' : '', tag.desc || '');
    });
    if (!parts.length) return '';
    return parts.join('');
  }

  /**
   * 个人简介（两行截断，缺失不渲染）。
   * @param {Object} p
   * @returns {string}
   */
  function descHTML(p) {
    const desc = String(p.desc || '');
    if (!desc) return '';
    return '<div class="tg-account__desc is-clamp">' + esc(desc) + '</div>';
  }

  /* ==========================================================================
   * 账号区
   * ========================================================================== */

  function accountHTML() {
    const session = TG.state.get('session');
    const vm = TG.state.get('mission');
    const user = session.user || {};
    const p = mergedProfile();
    const credit = vm && vm.known && vm.known.credit ? vm.credit : null;
    const sub = session.ok
      ? [user.id ? '站点 ID ' + user.id : '', credit === null ? '' : credit + ' 积分']
        .filter(Boolean).join(' · ') || '已登录'
      : '登录同步收藏与积分';
    const right = session.ok
      ? '<span class="tg-account__chev">' + icon('i-chevron') + '</span>'
      : '<button class="tg-btn tg-btn--ghost" type="button" data-action="login">登录</button>';
    // 登录记忆：有效期取服务端 expiresAt（本地时区 ISO），取不到就不显示这一行
    const until = session.ok && session.expiresAt ? String(session.expiresAt).slice(0, 10) : '';
    const expLine = until
      ? '<div class="tg-account__sub tg-account__exp">已登录 · 有效期至 ' + esc(until) + '</div>'
      : '';
    const rebirth = session.ok
      ? '<div class="tg-account__sub tg-account__rebirth" data-action="rebirth" role="button" tabindex="0" ' +
        'title="点击重新获取并复制转生码">' +
        '转生码 <span data-el="rebirth-code">' + esc(rebirthCode || rebirthHint || '—') + '</span></div>'
      : '';
    const badges = badgesHTML(p);
    const name = session.ok ? displayName(user) : '未登录';
    const head = badges
      ? '<div class="tg-account__head">' +
        '<div class="tg-account__name">' + esc(name) + '</div>' +
        '<div class="tg-account__badges">' + badges + '</div>' +
        '</div>'
      : '<div class="tg-account__name">' + esc(name) + '</div>';
    return '<div class="tg-account">' +
      ui.avatar(session.ok ? displayName(user) : '灵', user.avatar, 'tg-avatar--56') +
      '<div class="tg-account__main">' +
        head +
        '<div class="tg-account__sub">' + esc(sub) + '</div>' +
        rebirth +
        expLine +
        descHTML(p) +
      '</div>' +
      right +
      '</div>';
  }

  /** 只更新转生码值节点，避免整页重绘打断异步请求。 */
  function setRebirthValue(text) {
    if (!root) return;
    const el = root.querySelector('[data-el="rebirth-code"]');
    if (el) el.textContent = text;
  }

  /** 复制转生码；无剪贴板权限时降级为明文提示，照抄 views.js 的分享复制策略。 */
  function copyRebirthCode(code) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(function () {
        TG.toast('转生码已复制');
      }, function () {
        TG.toast('复制失败，可长按手动复制');
      });
      return;
    }
    TG.toast('转生码：' + code);
  }

  /**
   * 请求转生码并回填账号区。
   * @param {boolean} auto 自动请求时不显示「获取中」，避免开屏闪文案；
   *   同时决定是否强制刷新：自动拉取可吃代理 30 分钟缓存，
   *   用户手动点击必须 force（否则永远拿到缓存里的旧码 = 「转生码和网站不一致」）
   */
  function fetchRebirthCode(auto) {
    if (rebirthBusy || !root || !TG.api || typeof TG.api.rebirthCode !== 'function') {
      return Promise.resolve();
    }
    rebirthBusy = true;
    if (!auto) {
      setRebirthValue('获取中…');
    }
    return Promise.resolve(TG.api.rebirthCode(!auto)).then(function (env) {
      if (!root) return;
      // env.data 是 {code, stale, cached}：只有「本次真的取到」或「命中新鲜缓存」才展示
      const payload = (env && env.data && typeof env.data === 'object') ? env.data : {};
      const code = payload.code ? String(payload.code) : '';
      if (env && env.ok && code && payload.stale !== true) {
        rebirthCode = code;
        rebirthHint = '';
        setRebirthValue(code);
        // 自动拉取只展示，不偷偷写剪贴板；点击时才复制（3.0.9 修复）
        if (!auto) copyRebirthCode(code);
        return;
      }
      // stale：拿到的只是本地旧值，绝不当作当前转生码展示（站点即真源）
      rebirthCode = '';
      if (payload.stale === true) {
        rebirthHint = '可能已过期，点此重新获取';
        setRebirthValue(rebirthHint);
      } else {
        rebirthHint = '获取失败，点击重试';
        setRebirthValue(rebirthHint);
      }
      if (!auto && env && env.message) TG.toast(env.message, 'warn');
    }).catch(function () {
      rebirthCode = '';
      rebirthHint = '获取失败，点击重试';
      setRebirthValue(rebirthHint);
    }).then(function () {
      rebirthBusy = false;
    });
  }

  /* ==========================================================================
   * 签到 & 积分面板
   * ========================================================================== */

  function numHTML(value, big) {
    if (value === null || value === undefined) return '<span class="tg-mission__num is-na">—</span>';
    return '<span class="tg-mission__num' + (big ? ' is-big' : '') + '">' + esc(String(value)) + '</span>';
  }

  function statsHTML(vm) {
    const days = vm && vm.known && vm.known.days ? vm.days : null;
    const credit = vm && vm.known && vm.known.credit ? vm.credit : null;
    const money = vm && vm.known && vm.known.money ? vm.money : null;
    return '<div class="tg-mission__stats">' +
      '<div class="tg-mission__stat">' +
        '<span class="tg-mission__label">连续签到</span>' +
        (days === null
          ? '<span class="tg-mission__num is-na">—</span>'
          : '<span class="tg-mission__num">' + esc(String(days)) + '<i>天</i></span>') +
      '</div>' +
      '<div class="tg-mission__stat">' +
        '<span class="tg-mission__label">积分</span>' +
        numHTML(credit, true) +
      '</div>' +
      '<div class="tg-mission__stat">' +
        '<span class="tg-mission__label">灵币</span>' +
        (money === null
          ? '<span class="tg-mission__num is-na">—</span>'
          : '<span class="tg-mission__num is-small">' + esc(String(money)) + '<i>灵币</i></span>') +
      '</div>' +
      '</div>';
  }

  /**
   * 7 日格：站点不提供逐日明细，因此这是「连续天数」的可视化。
   * 填充格数 = min(days,7)，最右格 = 今日；days>7 时额外显示「连续 N 天」。
   * @param {number} days
   */
  function daysGridHTML(days) {
    const filled = Math.min(days, 7);
    const today = new Date();
    let cells = '';
    for (let i = 6; i >= 0; i -= 1) {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const isDone = (6 - i) < filled;
      cells += '<span class="tg-day' + (isDone ? ' is-done' : '') + '">' +
        (isDone ? icon('i-check') : WEEK[date.getDay()]) + '</span>';
    }
    return '<div class="tg-mission__days">' + cells + '</div>' +
      (days > 7 ? '<div class="tg-mission__daysnote">连续 ' + days + ' 天</div>' : '');
  }

  function signButtonHTML(vm) {
    const offline = !TG.env.online();
    if (offline) {
      return '<button class="tg-btn tg-btn--primary tg-mission__sign" type="button" disabled aria-disabled="true">离线，无法签到</button>';
    }
    if (vm && vm.signed === true) {
      return '<button class="tg-btn tg-btn--primary tg-mission__sign is-done" type="button" disabled aria-disabled="true">今日已签到 · 明天再来</button>';
    }
    const loading = TG.state.get('missionBusy') === true;
    return '<button class="tg-btn tg-btn--primary tg-mission__sign" type="button" data-action="sign"' +
      (loading ? ' disabled aria-disabled="true"' : '') + '>' +
      (loading ? '签到中…' : '立刻签到') + '</button>';
  }

  function taskHTML(vm) {
    const pct = vm && vm.known && vm.known.task ? vm.taskPct : null;
    if (pct === null || pct === undefined) return '';
    const value = U.clamp(pct, 0, 100);
    return '<div class="tg-mission__task">' +
      '<span class="tg-mission__tasklabel">今日任务</span>' +
      '<span class="tg-mission__taskbar"><i style="width:' + Math.round(value) + '%"></i></span>' +
      '<span class="tg-mission__taskpct">' + Math.round(value) + '%</span>' +
      '</div>';
  }

  function footHTML(vm) {
    const at = vm && vm.fetchedAt ? U.fmtHM(vm.fetchedAt) : '';
    return '<div class="tg-mission__foot' + (vm && vm.stale ? ' is-stale' : '') + '">' +
      esc(vm && vm.stale ? '离线数据 · 更新于 ' + (at || '—') : '更新于 ' + (at || '—')) +
      '<button class="tg-mission__refresh" type="button" data-action="refresh-mission" aria-label="刷新签到数据">' +
      icon('i-refresh') + '</button>' +
      '</div>';
  }

  function loginPanelHTML() {
    return '<div class="tg-mission tg-mission--prompt">' +
      '<span class="tg-mission__prompticon">' + icon('i-login') + '</span>' +
      '<div class="tg-mission__prompttext">' +
        '<div class="tg-mission__prompttitle">登录后查看签到与积分</div>' +
        '<div class="tg-mission__promptdesc">与网页端同一份数据，App 不本地累加</div>' +
      '</div>' +
      '<button class="tg-btn tg-btn--primary tg-btn--sm" type="button" data-action="login">登录</button>' +
      '</div>';
  }

  function expiredPanelHTML() {
    return '<div class="tg-mission is-expired">' +
      '<div class="tg-mission__expired">缓存已超过 24 小时<br><span>联网后查看最新签到与积分</span></div>' +
      '<button class="tg-btn tg-btn--primary tg-mission__sign" type="button" data-action="refresh-mission">联网刷新</button>' +
      '</div>';
  }

  function dataPanelHTML(vm) {
    const days = vm.known && vm.known.days ? vm.days : null;
    // 日历签到：整月日历替换原 7 日格，独立 VM（TG.state['calendar']），
    // 不塞进 missionVM，buildVM 一处不改（AC-16）。
    // 模块缺失（旧 APK 资源混用）时原样回退 daysGridHTML，保证零回归。
    let grid;
    if (TG.calendar && typeof TG.calendar.monthHTML === 'function') {
      grid = '<div class="tg-mission__hr"></div>' +
        TG.calendar.monthHTML(TG.state.get('calendar'), { stale: vm.stale, expired: vm.expired });
    } else {
      // 站点不提供 tk.days → 整块 7 日格隐藏（只保留数字与按钮，禁止用 0 冒充）
      grid = days === null
        ? ''
        : '<div class="tg-mission__hr"></div>' + daysGridHTML(days);
    }
    return '<div class="tg-mission' + (vm.stale ? ' is-stale' : '') + '">' +
      statsHTML(vm) +
      grid +
      '<div class="tg-mission__hr"></div>' +
      signButtonHTML(vm) +
      taskHTML(vm) +
      footHTML(vm) +
      '</div>';
  }

  function missionHTML() {
    const session = TG.state.get('session');
    const vm = TG.state.get('mission');
    if (!session.ok) return loginPanelHTML();
    if (!vm) {
      return '<div class="tg-mission">' +
        statsHTML(null) +
        '<div class="tg-mission__hr"></div>' +
        '<div class="tg-mission__daysnone">尚未同步签到数据</div>' +
        '<div class="tg-mission__hr"></div>' +
        signButtonHTML(null) +
        footHTML(null) +
        '</div>';
    }
    if (vm.expired) return expiredPanelHTML();
    return dataPanelHTML(vm);
  }

  /* ==========================================================================
   * 功能宫格 / 设置组
   * ========================================================================== */

  function gridHTML() {
    const cells = [
      { name: 'message', icon: 'i-chat', label: '消息' },
      { name: 'comments', icon: 'i-text', label: '我的评论' },
      { name: 'site-saved', icon: 'i-bookmark', label: '站点收藏' },
      { name: 'new-comments', icon: 'i-spark', label: '最新评论' }
    ];
    // T00/T02/T04：拓展包开启才出现鬼市 / 积分格；关闭态宫格严格 4 项。
    // FEATURES2：第二梯队任务/文档/问答再追加 3 格 → 3×3 共 9 格，仍整齐；
    // 友链放设置组单独一行（避免 10 格不对称）。三项均受同一 addon 门控。
    if (TG.addon && typeof TG.addon.on === 'function' && TG.addon.on()) {
      cells.push({ name: 'guishi', icon: 'i-spark', label: '鬼市' });
      cells.push({ name: 'gold', icon: 'i-trophy', label: '积分明细' });
      cells.push({ name: 'task', icon: 'i-trophy', label: '任务中心' });
      cells.push({ name: 'doc', icon: 'i-text', label: '文档中心' });
      cells.push({ name: 'ask', icon: 'i-chat', label: '问答频道' });
    }
    // TODOS T04：灰度实验室（gate.on 已叠加灰度命中 + addon 勾选），
    // 默认关 → 宫格严格保持原有项，对 9 大拓展功能零影响。
    if (TG.gate && typeof TG.gate.on === 'function' && TG.gate.on('grayLab')) {
      cells.push({ name: 'grayLab', icon: 'i-spark', label: '灰度实验室' });
    }
    return '<div class="tg-grid4">' + cells.map(function (cell) {
      let badge = '';
      if (cell.name === 'message') {
        const n = U.num(TG.state.get('messageUnread')) || 0;
        if (n > 0) badge = '<span class="tg-grid4__badge" data-ref="msgBadge">' + (n > 99 ? '99+' : n) + '</span>';
      }
      return '<button class="tg-grid4__cell" type="button" data-action="feature" data-name="' + cell.name + '">' +
        icon(cell.icon) + badge + '<span>' + cell.label + '</span></button>';
    }).join('') + '</div>';
  }

  function settingsHTML() {
    const prefs = TG.state.get('prefs');
    const bytes = TG.store.bytes();
    const fontPct = Math.round(prefs.fontScale * 100);
    return '<div class="tg-settings">' +
      ui.row.t('阅读偏好', '字号 ' + fontPct + '%', { action: 'sheet', id: 'prefs', chevron: true }) +
      ui.row.t('检查更新', TG.state.get('syncLabel') || '已最新', { action: 'check-update' }) +
      (TG.addon && typeof TG.addon.on === 'function' && TG.addon.on()
        ? ui.row.t('站点公告', '', { action: 'notices', chevron: true }) +
          ui.row.t('关注 / 粉丝', '', { action: 'follow-list', chevron: true }) +
          // FEATURES2：友情链接独立一行；data-name="links" 走统一 feature 分发（links.js 亦兜底）。
          '<button class="tg-row tg-row--t" type="button" data-action="feature" data-name="links">' +
            '<span class="tg-row__label">友情链接</span>' +
            '<span class="tg-row__chev">' + icon('i-chevron') + '</span>' +
          '</button>'
        : '') +
      ui.row.t('离线缓存', bytes === null || bytes < 1024 ? '—' : U.fmtSize(bytes)) +
      ui.row.t('诊断日志', TG.diag && TG.diag.pending() ? TG.diag.pending() + ' 份待上报' : '查看 / 一键上报', { action: 'diag-open', chevron: true }) +
      ui.row.t('清空收藏', '清除', { action: 'clear-bookmarks', danger: true }) +
      (TG.state.get('session').ok
        ? ui.row.t('退出登录', '', { action: 'logout', danger: true })
        : '') +
      '<a class="tg-row tg-row--t" href="https://www.talkghost.com" target="_blank" rel="noopener noreferrer">' +
      '<span class="tg-row__label">访问原网站</span><span class="tg-row__value">↗</span></a>' +
      ui.row.t('关于 · v' + ((TG.update && TG.update.localVersion && TG.update.localVersion()) || '3.0.1') +
        (assetBuild() ? ' · 前端 ' + assetBuild() : ''), '', { action: 'about', chevron: true }) +
      '</div>';
  }

  /* ==========================================================================
   * mount / update
   * ========================================================================== */

  function mount(container) {
    root = container || root;
    if (!root) return;
    injectCoverStyle();
    // 进入「我的」Tab：距上次拉取 >60 秒则自动刷新（PRD §6.4 时机 1）。
    // 本地状态不是「已签到」时必须强制回源：用户很可能刚在网站签完就切回 App，
    // 仍在 60 秒节流窗口内，只吃缓存就会一直显示未签到（真机已复现）。
    if (TG.social && TG.social.mission) {
      const vm = TG.state.get('mission');
      const trustCache = !!(vm && vm.signed === true);
      TG.social.mission.maybeRefresh(!trustCache).then(function () {
        if (root && TG.state.get('tab') === 'me') {
          fetchProfileIfNeeded();
          update();
        }
      });
    }
    // 进入「我的」Tab 拉一次消息未读数，只用于宫格角标（本地展示，不写站点状态）。
    if (TG.state.get('session').ok && TG.api && TG.api.message &&
        typeof TG.api.message.list === 'function') {
      TG.api.message.list().then(function (env) {
        if (!env || !env.ok || !env.data) return;
        const rows = Array.isArray(env.data.rows) ? env.data.rows : [];
        const n = U.num(env.data.unread) || 0;
        if (TG.msgread && typeof TG.msgread.adopt === 'function') {
          // 已读态唯一入口：由 msgread 统一重算并写 messageUnread（幂等，不重复扣减）。
          TG.msgread.adopt(rows, n);
        } else if (n !== (U.num(TG.state.get('messageUnread')) || 0)) {
          TG.state.set({ messageUnread: n });
        }
      }).catch(function () {
        /* 离线 / 未登录静默降级：不打扰用户，角标保持上次的值 */
      });
    }
    // 登录响应已带字段则不回源；字段不全时拉一次完整资料
    fetchProfileIfNeeded();
    update();
  }

  /** 只重画 DOM（不再触发网络），供轮询回调使用。 */
  function render() {
    if (!root) return;
    injectCoverStyle();
    root.innerHTML = coverHostHTML() +
      accountHTML() +
      '<section class="tg-sec tg-sec--mission">' + missionHTML() +
      '</section>' +
      '<section class="tg-sec">' +
        ui.row.t('我已发布过的帖子', '', { action: 'my-posts', chevron: true }) +
      '</section>' +
      '<section class="tg-sec">' + gridHTML() + '</section>' +
      '<section class="tg-sec">' + settingsHTML() + '</section>' +
      '<div class="tg-foot">内容来自 talkghost.com，仅供个人阅读。版权归原作者及原网站所有。</div>';
    applyCover();
    // 登录态首次进入才自动拉取；后续切页复用模块级 flag，不重复打接口。
    if (TG.state.get('session').ok && !rebirthAutoRequested) {
      rebirthAutoRequested = true;
      fetchRebirthCode(true);
    }
  }

  function update() {
    render();
  }

  /* ==========================================================================
   * 交互
   * ========================================================================== */

  /**
   * 消息角标即时刷新：只读 state.messageUnread，就地更新单个徽标节点，
   * 不整页重绘（避免打断 cover 加载与转生码异步）。
   * 0 → 移除节点；>99 → 显示 99+；正数 → 直接写文本。
   */
  TG.state.sub('messageUnread', function (value) {
    if (!root) return;
    const cell = root.querySelector('[data-name="message"]');
    if (!cell) return;
    let badge = cell.querySelector('[data-ref="msgBadge"]');
    const n = U.num(value) || 0;
    if (n <= 0) {
      if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'tg-grid4__badge';
      badge.setAttribute('data-ref', 'msgBadge');
      cell.appendChild(badge);
    }
    badge.textContent = n > 99 ? '99+' : String(n);
  });

  ui.on('rebirth', function () {
    if (!TG.state.get('session').ok) return;
    fetchRebirthCode(false);
  });

  ui.on('sign', function () {
    // T05 接线点：存在 TG.social.mission.sign 时走真实接口，否则给出占位提示
    if (TG.social && TG.social.mission && typeof TG.social.mission.sign === 'function') {
      TG.state.set({ missionBusy: true });
      update();
      Promise.resolve(TG.social.mission.sign()).then(function (env) {
        TG.state.set({ missionBusy: false });
        if (!env || !env.ok) {
          TG.toast((env && env.message) || '签到失败，请重试', 'warn');
        }
        update();
      });
      return;
    }
    TG.toast('签到功能即将开放');
  });

  ui.on('refresh-mission', function () {
    if (TG.social && TG.social.mission && typeof TG.social.mission.refresh === 'function') {
      Promise.resolve(TG.social.mission.refresh(true)).then(function () {
        // 签到数据刷新后顺带回源补齐资料（getUserInfo 与签到同源）
        fetchProfile();
        update();
      });
      return;
    }
    if (!TG.env.online()) {
      TG.toast('离线，无法刷新', 'warn');
      return;
    }
    TG.toast('刷新签到数据 · 即将接入');
  });

  ui.on('feature', function (el) {
    const name = el.getAttribute('data-name');
    if (name === 'site-saved') {
      TG.state.set({ list: { filter: 'site' } });
      TG.bus.emit('tg:tab', 'saved');
      return;
    }
    // FEATURES2：第二梯队 4 个入口与既有拓展入口共用同一门控；关闭态一律不分发、不发请求。
    if (name === 'guishi' || name === 'gold' ||
        name === 'task' || name === 'doc' || name === 'ask' || name === 'links') {
      if (!TG.addon || !TG.addon.on()) return;
      TG.bus.emit('tg:tab', name);
      return;
    }
    // TODOS T04：灰度实验室双重门控（gate.on 已含 addon），深链绕过也不分发。
    if (name === 'grayLab') {
      if (!TG.gate || !TG.gate.on('grayLab')) return;
      TG.bus.emit('tg:tab', name);
      return;
    }
    if (name === 'message') {
      if (TG.overlays && TG.overlays.message && typeof TG.overlays.message.open === 'function') {
        TG.overlays.message.open();
      } else {
        TG.toast('当前版本不支持消息通知', 'warn');
      }
      return;
    }
    // 私信 / 我的评论列表不在这次范围内，保持原「即将开放」文案不动。
    const labels = { comments: '我的评论', 'new-comments': '最新评论' };
    TG.toast((labels[name] || '该功能') + '即将开放');
  });

  /** 我的发布：入口行分发到 myPosts 覆盖层（模块缺失时给固定提示，不崩）。 */
  ui.on('my-posts', function () {
    if (TG.overlays && TG.overlays.myPosts && typeof TG.overlays.myPosts.open === 'function') {
      TG.overlays.myPosts.open();
    } else {
      TG.toast('当前版本不支持我的发布', 'warn');
    }
  });

  ui.on('sheet', function (el) {
    const kind = el.getAttribute('data-id') || 'prefs';
    TG.overlays.sheets.open(kind);
  });

  ui.on('check-update', function () {
    // T00：拓展开关放在检查更新面板里，所以无论有无新版本都必须打开面板。
    // 原「仅 hasUpdate 才 open」改为「总是 open」；下载 / 安装链路一字未改。
    if (TG.update && typeof TG.update.open === 'function') {
      TG.update.check(true);
      TG.update.open({ skipCheck: true });
    } else if (TG.update && typeof TG.update.check === 'function') {
      TG.update.check(true).then(function (res) {
        if (res && res.hasUpdate) TG.update.open();
      });
    }
    TG.data.sync(true).then(function (res) {
      if (res && res.ok) {
        TG.state.set({ syncLabel: res.count ? '新增 ' + res.count + ' 篇' : '已最新' });
        update();
        TG.toast(res.count ? '已同步 ' + res.count + ' 篇新内容' : '已是最新内容');
        // 内容同步成功后顺带回源刷新资料
        fetchProfile();
      } else {
        TG.state.set({ syncLabel: '失败' });
        update();
        TG.toast((res && res.message) || '检查更新失败', 'warn');
      }
    });
  });

  ui.on('clear-bookmarks', function () {
    TG.overlays.sheets.open('clear-bookmarks');
  });

  ui.on('clear-bookmarks-do', function () {
    TG.store.set('bookmarks', []);
    TG.bus.emit('tg:bookmarks', { id: '', saved: false });
    TG.overlays.sheetClose();
    update();
    TG.views.update('saved');
    TG.toast('收藏已清空');
  });

  ui.on('logout', function () {
    if (!TG.state.get('session').ok) {
      TG.toast('当前未登录', 'warn');
      return;
    }
    TG.overlays.sheets.open('logout-confirm');
  });

  ui.on('logout-confirm-do', function () {
    TG.overlays.sheetClose();
    if (!TG.api || typeof TG.api.logout !== 'function') {
      TG.toast('当前版本不支持退出登录', 'warn');
      return;
    }
    TG.api.logout().then(function (res) {
      if (!res || !res.ok) {
        TG.toast((res && res.message) || '退出失败，请重试', 'warn');
        return;
      }
      // 用户主动退出：走 session.forget 清本地痕迹并发 tg:session，
      // 刻意不广播 tg:auth-lost，避免误弹「登录已过期」。
      TG.session.forget();
      // 清会话内已读集合（msgread 内部也会写 messageUnread=0，此处保留原 state 写入兜底）。
      if (TG.msgread && typeof TG.msgread.clear === 'function') TG.msgread.clear();
      TG.state.set({ messageUnread: 0 });
      update();
      TG.toast('已退出登录');
    }).catch(function () {
      TG.toast('退出失败，请重试', 'warn');
    });
  });

  ui.on('diag-open', function () {
    if (!TG.diag) {
      TG.toast('诊断模块未加载', 'warn');
      return;
    }
    const el = ui.layer('sheet');
    if (!el) return;
    const r = TG.diag.buildReport();
    const preview = JSON.stringify(r, null, 2).slice(0, 4000);
    /* 诊断日志页专属容器 .tg-diag-sheet：白底黑字样式全部限定在此作用域，
       不再复用通用 .tg-sheet 的暗色 token；不改动共享的 #layer-sheet 层，
       因此字号面板 / 关于 / 清空收藏等其它 sheet 仍保持原有主题。 */
    el.innerHTML =
      '<div class="tg-diag-sheet" role="document">' +
        '<div class="tg-layer__head tg-diag-sheet__head">' +
          '<button class="tg-layer__close tg-diag-sheet__close" data-action="close" data-layer="sheet" type="button" aria-label="关闭诊断日志">' + icon('i-close') + '</button>' +
          '<h2 class="tg-layer__title tg-diag-sheet__title">诊断日志</h2>' +
        '</div>' +
        '<div class="tg-layer__body tg-diag-sheet__body">' +
          '<div class="tg-row tg-row--t"><span>traceId</span><span>' + esc(r.traceId) + '</span></div>' +
          '<div class="tg-row tg-row--t"><span>错误 / 接口 / 动作</span><span>' +
            r.errors.length + ' / ' + r.http.length + ' / ' + r.actions.length + '</span></div>' +
          '<div class="tg-row tg-row--t"><span>构建标记</span><span>' + esc(r.build.assetBuild) + '</span></div>' +
          '<div class="tg-row tg-row--t"><span>待上报</span><span>' + TG.diag.pending() + ' 份</span></div>' +
          '<pre class="tg-diag-preview tg-diag-sheet__preview">' + esc(preview) + '</pre>' +
          '<div class="tg-diag-sheet__actions">' +
            '<button class="tg-btn tg-btn--primary tg-diag-sheet__btn--primary" data-action="diag-upload" type="button">一键上报</button>' +
            '<button class="tg-btn tg-diag-sheet__btn--ghost" data-action="diag-retry" type="button">重试待上报</button>' +
          '</div>' +
          '<div class="tg-row tg-row--t"><span>上报回执</span><span data-el="diag-receipt">—</span></div>' +
        '</div>' +
      '</div>';
    ui.stack.push('sheet');
  });

  ui.on('diag-upload', function () {
    if (!TG.diag) return;
    TG.diag.upload().then(function (res) {
      const box = document.querySelector('[data-el="diag-receipt"]');
      if (box) box.textContent = res.ok ? res.receipt : (res.message || '失败');
      if (!res.ok) TG.toast(res.message, 'warn');
      else TG.toast('回执 ' + res.receipt);
    });
  });

  ui.on('diag-retry', function () {
    if (!TG.diag) return;
    TG.diag.retryQueue().then(function (res) {
      const box = document.querySelector('[data-el="diag-receipt"]');
      if (box && res.receipt) box.textContent = res.receipt;
      TG.toast(res.ok ? '已清空待上报队列' : (res.message || '仍有待上报'), res.ok ? '' : 'warn');
    });
  });

  ui.on('about', function () {
    TG.overlays.sheets.open('about');
    // T02：拓展包开启时「关于」面板追加站点关于正文；关闭时保持 3.3.9 原 sheet。
    if (TG.addon && TG.addon.on() && TG.notice && typeof TG.notice.renderAbout === 'function') {
      const sheet = ui.layer('sheet');
      const box = sheet && sheet.querySelector('[data-ref="siteAbout"]');
      if (box) TG.notice.renderAbout(box);
    }
  });

  /* ==========================================================================
   * 登录 / 登出事件：动态更新背景图与资料展示
   * ========================================================================== */

  TG.bus.on('tg:session', function (session) {
    // 登录态变化后允许新会话重新自动拉取一次身份资料
    profileSynced = false;
    rebirthAutoRequested = false;
    rebirthBusy = false;
    rebirthCode = '';
    rebirthHint = '';
    // 登出 / 会话失效：清除背景图、清空持久化资料
    if (!session || !session.ok) {
      clearPersistedProfile();
      applyCover();
      return;
    }
    // 登录成功：字段不全时回源补齐，然后重绘（app.js 亦会触发一次 update）
    if (TG.state.get('tab') === 'me') {
      fetchProfileIfNeeded();
      update();
    }
  });

  TG.profile = {
    mount: mount,
    update: update,
    refresh: fetchProfile,
    /* 作者页复用同一套徽章样式与渲染逻辑，避免两处各写一份。 */
    ensureBadgeStyle: injectCoverStyle,
    badgesHTML: badgesHTML
  };
})(window.TG = window.TG || {});
