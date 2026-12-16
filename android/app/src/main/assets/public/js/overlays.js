/**
 * overlays.js — 覆盖层内容：搜索（60）、作者页（40）、登录（80）、通用底部面板（70）。
 *
 * 只负责「层内画什么、点了做什么」；压栈/滚动锁/返回键由 TG.ui.stack 统一处理。
 * 表单区（登录 / 搜索输入）在打开后不再整体重绘，避免丢焦点。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  /* ==========================================================================
   * 作者身份（昵称 / 认证 / 称号 / 等级）
   *
   * 本地 articles.js 只有 author（昵称）/ author_id（slug），没有认证与称号字段。
   * 站点 b2/v1/getUserPublicData(user_id=<WP 数字 id>) 匿名可读，返回真实字段：
   *   name / user_title / verify / lv.lv.{name,lv}；作者页 HTML 的
   *   authorBadges（个人认证等）/ authorTags（站长、女神等 tag）由代理一并解析。
   * 代理路由 /api/author/<key> 在 server.py 与 Router.kt 两侧同时返回 identity，
   * 因此桌面 / WebView 行为一致；拿不到数据时只显示本地索引已有的内容，不造假。
   * ========================================================================== */

  /** 同一 key 在一次会话内只联网拉一次；无网络时保留本地索引展示。 */
  const authorIdentityCache = new Map();
  let authorFetchSeq = 0;

  /**
   * 圈子作者 preset 注册表：circle.js 渲染头像时按稳定 key 登记 {name,avatar}，
   * 全局 open-author 委托点击时按 data-key 取用，走 preset 直渲染。
   * 这样无需把头像 URL 塞进 data 属性（避免超长/特殊字符转义问题），
   * 也让「非文章体系的圈子作者」能打开作者卡而不用查 articles 索引。
   */
  const authorPresets = new Map();
  function registerAuthorPreset(key, preset) {
    if (key === null || key === undefined || !preset || typeof preset !== 'object') return;
    authorPresets.set(String(key), {
      name: String(preset.name || ''),
      avatar: String(preset.avatar || ''),
      // 3.3.3：站点数字用户 id + 主页 link/lv/vip，供圈子作者身份双源核验（无 siteId 者为 name-hash preset）。
      siteId: U.num(preset.siteId) || 0,
      link: String(preset.link || ''),
      lv: String(preset.lv || ''),
      vip: String(preset.vip || ''),
      source: preset.source === 'circle' ? 'circle' : ''
    });
  }

  /**
   * 认证文案：站点 authorBadges.name（「个人认证」等）优先；
   * 官方认证名里不一定带「认证」二字（如「中国灵异网官方账号」），
   * 此时用 verify=1 渲染「已认证」，称号另由 user_title 展示，不编造文案。
   * @param {Object} identity
   * @returns {*}
   */
  function verifyLabel(identity) {
    const named = String(identity.badgeName || '');
    const verified = identity.verify === true || identity.verify === 1 || identity.verify === '1';
    if (verified && named && /认证|实名/i.test(named)) return named;
    if (verified) return '已认证';
    return named || identity.verify;
  }

  /**
   * 站点身份资料 → profile.js 的资料结构（复用 tg-badge--* 样式，不自创样式）。
   * getUserPublicData 的 lv 是 {lv:{name,lv:'lvN'}}，profile.js readLv 只认数字，
   * 这里把 'lvN' 归一化成 {level:N,name}，避免渲染出 lvNaN。
   * @param {Object} identity /api/author/<key> 的 identity 字段
   * @returns {{user_title:string, verify:*, b2zy_badges:Array, lv:*}|null}
   */
  function identityProfile(identity) {
    if (!identity || typeof identity !== 'object') return null;
    let lvRaw = identity.lv;
    // 桌面代理下发 {lv:{name,lv:'lvN'}}；旧版原生代理可能只下发内层 {name,lv:'lvN'}，
    // 甚至直接是 'lvN'。三者都归一化成 {level:N,name}，杜绝渲染出 lvNaN。
    if (lvRaw && typeof lvRaw === 'object' && lvRaw.lv && typeof lvRaw.lv === 'object') {
      lvRaw = lvRaw.lv;
    }
    if (lvRaw && typeof lvRaw === 'object') {
      if (typeof lvRaw.lv === 'string' || typeof lvRaw.lv === 'number') {
        const m = /^lv(\d+)$/i.exec(String(lvRaw.lv).trim());
        lvRaw = m ? { level: Number(m[1]), name: String(lvRaw.name || '') } : null;
      } else if (lvRaw.level !== undefined) {
        lvRaw = { level: Number(lvRaw.level), name: String(lvRaw.name || '') };
      } else {
        lvRaw = null;
      }
    } else if (typeof lvRaw === 'string' || typeof lvRaw === 'number') {
      const m = /^lv(\d+)$/i.exec(String(lvRaw).trim());
      lvRaw = m ? { level: Number(m[1]), name: '' } : null;
    }
    if (lvRaw && (!Number.isFinite(Number(lvRaw.level)) || Number(lvRaw.level) < 0)) lvRaw = null;
    // 3.3.3：站点 authorTags 可以是带 {name,color,desc} 的对象（个人标签，颜色是真值），
    // 也可以是纯字符串（旧 b2zy 徽章）。两条通道互斥，避免同名标签渲染两次。
    const tags = Array.isArray(identity.tags) ? identity.tags : [];
    const b2zyBadges = [];
    const specialTags = [];
    const specialNames = Object.create(null);
    tags.forEach(function (tag) {
      if (typeof tag === 'string') {
        if (tag) b2zyBadges.push(tag);
        return;
      }
      if (!tag || typeof tag !== 'object') return;
      const name = String(tag.name || tag.title || '');
      if (!name) return;
      specialNames[name] = true;
      specialTags.push({
        name: name,
        color: String(tag.color || ''),
        desc: String(tag.desc || '')
      });
    });
    const p = {
      user_title: String(identity.user_title || ''),
      verify: verifyLabel(identity),
      b2zy_badges: b2zyBadges.filter(function (name) {
        return !specialNames[name];
      }),
      specialTags: specialTags,
      lv: lvRaw || null
    };
    const hasBadge = !!(p.lv && p.lv.level !== null && p.lv.level !== undefined) ||
      !!p.verify || !!p.user_title || p.b2zy_badges.length > 0 || specialTags.length > 0;
    return hasBadge ? p : null;
  }

  /* ---- 3.3.3 作者主页：背景 / 简介 / 身份核验公共工具 ---- */

  /** 姓名归一化：trim + toLowerCase + 全角空格/全角数字归一（不做模糊/包含匹配）。 */
  function normalizeIdentityName(value) {
    return String(value == null ? '' : value)
      .replace(/\u3000/g, ' ')          // 全角空格
      .replace(/[\uFF10-\uFF19]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0); // 全角数字 → 半角
      })
      .trim()
      .toLowerCase();
  }

  /**
   * 姓名硬闸：归一化后必须完全相等才放行；空值 / 包含匹配一律 false。
   * @param {*} candidate 站点返回的姓名
   * @param {*} expected preset 绑定的姓名
   * @returns {boolean}
   */
  function verifyIdentityMatch(candidate, expected) {
    const a = normalizeIdentityName(candidate);
    const b = normalizeIdentityName(expected);
    return !!(a && b && a === b);
  }

  /** 作者背景 HTML：同源头像模糊铺底 + 渐变淡出；无合法头像 → 纯渐变兜底。 */
  function authorCoverHTML(avatarUrl) {
    const url = String(avatarUrl || '').trim();
    const usable = /^https?:\/\//i.test(url);
    return '<div class="tg-authorhead__cover' + (usable ? '' : ' is-fallback') + '">' +
      (usable
        ? '<img class="tg-authorhead__cover__img" src="' + esc(url) + '" alt="" ' +
          'decoding="async" referrerpolicy="no-referrer">'
        : '') +
      '<div class="tg-authorhead__cover__fade"></div>' +
      '</div>';
  }

  /** 绑定背景 img 的加载/失败态（含已被缓存立即完成的情况）。 */
  function bindAuthorCover(el) {
    if (!el) return;
    const cover = el.querySelector('.tg-authorhead__cover');
    if (!cover) return;
    const img = cover.querySelector('.tg-authorhead__cover__img');
    if (!img) return;
    img.addEventListener('load', function () { img.classList.add('is-loaded'); });
    img.addEventListener('error', function () { cover.classList.add('is-fallback'); });
    if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded');
  }

  /**
   * 身份接口顺带回源头像时补背景：仅当本地没有任何同源头像 src 才替换，绝不碰 session.user.cover。
   */
  function ensureAuthorCoverFromAvatar(el, avatarUrl) {
    const url = String(avatarUrl || '').trim();
    if (!el || !/^https?:\/\//i.test(url)) return;
    const cover = el.querySelector('.tg-authorhead__cover');
    if (!cover) return;
    let img = cover.querySelector('.tg-authorhead__cover__img');
    if (img && img.getAttribute('src')) return;
    if (!img) {
      img = document.createElement('img');
      img.className = 'tg-authorhead__cover__img';
      img.alt = '';
      img.setAttribute('decoding', 'async');
      img.setAttribute('referrerpolicy', 'no-referrer');
      cover.insertBefore(img, cover.firstChild);
    }
    cover.classList.remove('is-fallback');
    bindAuthorCover(el);
    img.src = url;
  }

  /** 插入降级提示（同一页只保留一条），固定文案由调用方给出。 */
  function insertAuthorNotice(el, text) {
    if (!el || !text) return;
    if (el.querySelector('.tg-authorhead__notice')) return;
    const head = el.querySelector('.tg-authorhead');
    const node = document.createElement('div');
    node.className = 'tg-authorhead__notice';
    node.textContent = String(text);
    if (head && head.parentNode) head.parentNode.insertBefore(node, head.nextSibling);
  }

  /** 简介兜底：不存在时用 identity.desc 生成（含展开按钮），存在但为空则回填。 */
  function applyAuthorBio(el, desc) {
    if (!el || !desc) return;
    const text = String(desc).trim();
    if (!text) return;
    const box = el.querySelector('[data-ref="bio"]');
    if (box) {
      if (!String(box.textContent || '').trim()) {
        box.textContent = text;
        box.classList.add('is-clamp');
        let more = el.querySelector('[data-action="bio-more"]');
        if (!more) {
          more = document.createElement('button');
          more.className = 'tg-authorbio__more';
          more.type = 'button';
          more.setAttribute('data-action', 'bio-more');
          more.textContent = '展开';
          box.parentNode.insertBefore(more, box.nextSibling);
        } else {
          more.hidden = false;
        }
      }
      return;
    }
    const hr = el.querySelector('.tg-authorhead__hr');
    const wrap = document.createElement('div');
    wrap.innerHTML = '<div class="tg-authorbio is-clamp" data-ref="bio">' + esc(text) + '</div>' +
      '<button class="tg-authorbio__more" type="button" data-action="bio-more">展开</button>';
    const frag = document.createDocumentFragment();
    while (wrap.firstChild) frag.appendChild(wrap.firstChild);
    if (hr && hr.parentNode) hr.parentNode.insertBefore(frag, hr);
  }

  /**
   * 把联网拿到的身份资料补进已打开的作者页（仅更新头部，不动文章列表）。
   * @param {HTMLElement} el 作者层节点
   * @param {string} key 作者 slug
   * @param {Object} identity 站点身份资料
   * @param {string} [coverAvatar] 同源头像候选，仅本地无头像时用于背景
   */
  function applyAuthorIdentity(el, key, identity, coverAvatar) {
    if (!el || el.dataset.authorKey !== key || !identity || typeof identity !== 'object') return;
    if (TG.profile && typeof TG.profile.ensureBadgeStyle === 'function') {
      TG.profile.ensureBadgeStyle();
    }
    const p = identityProfile(identity);
    if (p && TG.profile && typeof TG.profile.badgesHTML === 'function') {
      const box = el.querySelector('[data-ref="authorBadges"]');
      if (box) box.innerHTML = TG.profile.badgesHTML(p);
    }
    // 站点 desc 作 bio 兜底（本地 bio 优先，缺失/空时回填）。
    applyAuthorBio(el, identity.desc);
    // 同源头像候选补背景（不改 session.user.cover）。
    ensureAuthorCoverFromAvatar(el, coverAvatar);
    const name = String(identity.name || '').trim();
    if (!name) return;
    const nameEl = el.querySelector('[data-ref="authorName"]');
    if (nameEl) nameEl.textContent = name;
    const subEl = el.querySelector('[data-ref="authorSub"]');
    if (subEl && subEl.dataset.count) {
      subEl.textContent = name + ' · 共 ' + subEl.dataset.count + ' 篇';
    }
  }

  /**
   * 异步补齐作者身份；离线 / 代理不支持时静默降级，不影响本地索引展示。
   * @param {string} key 作者 slug
   * @param {HTMLElement} el 作者层节点
   */
  function fetchAuthorIdentity(key, el) {
    if (!key || !el || !TG.api || typeof TG.api.get !== 'function') return;
    if (authorIdentityCache.has(key)) {
      const cached = authorIdentityCache.get(key);
      applyAuthorIdentity(el, key, cached.identity, cached.avatar);
      return;
    }
    const seq = ++authorFetchSeq;
    TG.api.get('/api/author/' + encodeURIComponent(key), { timeout: 12000 })
      .then(function (env) {
        if (seq !== authorFetchSeq || el.dataset.authorKey !== key || !env || !env.ok || !env.data) return;
        const identity = (env.data && env.data.identity) ? env.data.identity : null;
        const avatar = (env.data.author && env.data.author.author_avatar) || '';
        authorIdentityCache.set(key, { identity: identity, avatar: avatar });
        applyAuthorIdentity(el, key, identity, avatar);
      })
      .catch(function () {
        // 离线或代理不支持新增字段：保留本地索引的昵称与文章数
      });
  }

  /**
   * 圈子作者身份缓存：仅存通过「id + 姓名」双闸的结果，按 siteId 键。
   * 失败结果不缓存（下次进入可重验），避免把未核验资料顶到别人主页上。
   */
  const circleIdentityCache = new Map();

  /**
   * 把身份资料写进圈子作者页（复用文章页同一套 identityProfile + badgesHTML）。
   * @param {HTMLElement} el 作者层节点
   * @param {Object} preset 圈子作者 preset（name/avatar/siteId）
   * @param {Object} identity 已通过闸门核验的身份资料
   * @param {boolean} partial 增强源（带色 authorTags）失败
   * @param {string} key 本次 key（异步防串）
   * @param {number} seq 本次请求序号（异步防串）
   */
  function applyCircleIdentity(el, preset, identity, partial, key, seq) {
    if (!el || el.dataset.authorKey !== key || seq !== authorFetchSeq) return;
    if (!identity || typeof identity !== 'object') return;
    if (TG.profile && typeof TG.profile.ensureBadgeStyle === 'function') {
      TG.profile.ensureBadgeStyle();
    }
    const p = identityProfile(identity);
    if (p && TG.profile && typeof TG.profile.badgesHTML === 'function') {
      const box = el.querySelector('[data-ref="authorBadges"]');
      if (box) box.innerHTML = TG.profile.badgesHTML(p);
    }
    // 简介取站点 desc（preset 无本地 bio），保持零伪造。
    applyAuthorBio(el, identity.desc);
    // 背景用 preset.avatar（已与 preset.name 同源绑定），openAuthor 已渲染，这里兜底补齐。
    ensureAuthorCoverFromAvatar(el, preset && preset.avatar);
    // 副标题固定昵称，不写「共 0 篇」（textContent 直接写原文，勿 esc）。
    const subEl = el.querySelector('[data-ref="authorSub"]');
    if (subEl) subEl.textContent = String((preset && preset.name) || '');
    if (partial) insertAuthorNotice(el, '部分勋章暂不可用');
  }

  /**
   * 圈子作者身份双源核验（按 siteId 直查，绝不拿 preset key 走 /api/author 猜）。
   * 主源 getUserPublicData 按 user_id 直查 + 姓名硬闸；增强源 /api/author/<siteId>
   * 双闸（author_id===siteId 且姓名匹配）。任一闸失败整包丢弃，只留诚实降级态。
   * @param {{siteId:number, name:string, avatar:string}} preset
   * @param {HTMLElement} el 作者层节点
   * @returns {Promise<void>} 永不 reject
   */
  function fetchCircleAuthorIdentity(preset, el) {
    const siteId = preset && U.num(preset.siteId);
    const expectedName = String((preset && preset.name) || '');
    // name-hash preset 无站点 id：零请求，直接降级（由 openAuthor 渲染 notice）。
    if (!el || !siteId || siteId <= 0 || !expectedName) return Promise.resolve();
    const key = String(el.dataset.authorKey || '');
    const seq = ++authorFetchSeq;
    if (circleIdentityCache.has(siteId)) {
      const cached = circleIdentityCache.get(siteId);
      applyCircleIdentity(el, preset, cached.identity, cached.partial, key, seq);
      return Promise.resolve();
    }
    if (!TG.api || typeof TG.api.call !== 'function' || typeof TG.api.get !== 'function') {
      insertAuthorNotice(el, '该作者身份信息有限');
      return Promise.resolve();
    }

    // 主源：按数字 user_id 直查站点 b2 接口，从根上避开 preset key 的 slug 歧义。
    // noAuthBroadcast：身份探测的 401 只表示「该接口需登录/取不到」，不是会话过期，
    // 避免进作者页就把用户静默登出（与 /api/author 既有口径一致；不改 api.js）。
    return TG.api.call('getUserPublicData', { user_id: siteId }, { timeout: 12000, noAuthBroadcast: true })
      .then(function (env) {
        if (seq !== authorFetchSeq || el.dataset.authorKey !== key) return null;
        if (!env || !env.ok || !env.data) return null;
        const data = env.data;
        // getName 兼容 {name} / {user_name}，代理可能再包一层 data。
        const root = (data.data && typeof data.data === 'object') ? data.data : data;
        const siteName = String(root.name || root.user_name || data.name || data.user_name || '');
        if (!verifyIdentityMatch(siteName, expectedName)) return null; // 姓名硬闸：整包丢弃
        return {
          name: siteName,
          user_title: String(root.user_title || data.user_title || ''),
          verify: root.verify !== undefined ? root.verify : data.verify,
          lv: root.lv !== undefined ? root.lv : data.lv,
          badgeName: String(root.badgeName || data.badgeName || ''),
          desc: String(root.desc || data.desc || ''),
          tags: []
        };
      })
      .then(function (identity) {
        if (!identity) {
          if (seq === authorFetchSeq && el.dataset.authorKey === key) {
            insertAuthorNotice(el, '该作者身份信息有限');
          }
          return null;
        }
        // 增强源：同源（同一数字 id）取带颜色的 authorTags。
        return TG.api.get('/api/author/' + encodeURIComponent(String(siteId)), { timeout: 12000, noAuthBroadcast: true })
          .then(function (extra) {
            if (seq !== authorFetchSeq || el.dataset.authorKey !== key) return null;
            const okShape = extra && extra.ok && extra.data && extra.data.author && extra.data.identity;
            if (okShape) {
              const authorId = String(extra.data.author.author_id || '');
              const extraName = String(extra.data.identity.name || extra.data.author.author || '');
              // 双闸：author_id === siteId 且姓名匹配。任一闸门不符 = 整包丢弃
              // （连主源已核验的 user_title/verify/lv/desc 也不渲染），只留诚实降级。
              if (authorId !== String(siteId) || !verifyIdentityMatch(extraName, expectedName)) {
                if (seq === authorFetchSeq && el.dataset.authorKey === key) {
                  insertAuthorNotice(el, '该作者身份信息有限');
                }
                return null;
              }
              identity.badgeName = String(extra.data.identity.badgeName || '');
              identity.tags = extra.data.identity.tags;
              if (extra.data.identity.desc) identity.desc = String(extra.data.identity.desc);
              if (extra.data.identity.user_title) identity.user_title = String(extra.data.identity.user_title);
              if (extra.data.identity.verify !== undefined) identity.verify = extra.data.identity.verify;
              if (extra.data.identity.lv !== undefined) identity.lv = extra.data.identity.lv;
              circleIdentityCache.set(siteId, { identity: identity, partial: false });
              applyCircleIdentity(el, preset, identity, false, key, seq);
              return identity;
            }
            // 增强源无数据/404/业务失败（非闸门不符）：保留已核验主源，标注部分勋章暂不可用。
            if (seq === authorFetchSeq && el.dataset.authorKey === key) {
              circleIdentityCache.set(siteId, { identity: identity, partial: true });
              applyCircleIdentity(el, preset, identity, true, key, seq);
            }
            return identity;
          })
          .catch(function () {
            // 增强源网络失败：保留主源已核验资料，标注部分勋章暂不可用。
            if (seq === authorFetchSeq && el.dataset.authorKey === key) {
              circleIdentityCache.set(siteId, { identity: identity, partial: true });
              applyCircleIdentity(el, preset, identity, true, key, seq);
            }
            return null;
          });
      })
      .catch(function () {
        // 主源网络失败：不渲染任何未核验身份，显示诚实降级。
        if (seq === authorFetchSeq && el.dataset.authorKey === key) {
          insertAuthorNotice(el, '该作者身份信息有限');
        }
        return null;
      });
  }

  /* ==========================================================================
   * 搜索（层 60）
   * ========================================================================== */

  let searchInput = null;
  let searchBody = null;

  function recentList() {
    const list = TG.store.get('recent_search', []);
    return Array.isArray(list) ? list.slice(0, 8) : [];
  }

  function pushRecent(kw) {
    const key = String(kw || '').trim();
    if (!key) return;
    const list = recentList().filter(function (item) {
      return item !== key;
    });
    list.unshift(key);
    TG.store.set('recent_search', list.slice(0, 8));
  }

  function idleHTML() {
    const recent = recentList();
    const chips = recent.length
      ? recent.map(function (kw) {
        return '<button class="tg-chip" type="button" data-action="search-recent" data-q="' + esc(kw) + '">' + esc(kw) + '</button>';
      }).join('')
      : '<span class="tg-search__hint">输入关键词，例如「鬼压床」「梦境」</span>';
    return '<div class="tg-search__block">' +
        '<div class="tg-search__blockhead">最近搜索' +
        (recent.length ? '<button class="tg-search__clear" type="button" data-action="recent-clear">清空</button>' : '') +
        '</div>' +
        '<div class="tg-chips">' + chips + '</div>' +
      '</div>' +
      '<div class="tg-search__block">' +
        '<div class="tg-search__blockhead">大家都在搜</div>' +
        '<div class="tg-chips">' +
          '<button class="tg-chip" type="button" data-action="search-recent" data-q="讨来斋">讨来斋</button>' +
          '<button class="tg-chip" type="button" data-action="search-recent" data-q="地府打工人">地府打工人</button>' +
          '<button class="tg-chip" type="button" data-action="search-recent" data-q="鬼压床">鬼压床</button>' +
        '</div>' +
      '</div>';
  }

  /** T00/T05：拓展包关闭时搜索行为逐字保持 3.3.9 本地过滤。 */
  function addonSearchOn() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on()) &&
      !!(TG.search && typeof TG.search.search === 'function') &&
      !!(TG.api && typeof TG.api.search === 'function');
  }
  let siteSearchSeq = 0;

  function resultsHTML(kw) {
    if (addonSearchOn()) {
      // 开启态：先给加载态，结果由 runSearch 异步回填（含失败 / 空态）。
      return '<div class="tg-search__count">正在搜索「' + esc(kw) + '」…</div>';
    }
    const items = TG.data.search(kw);
    if (!items.length) {
      return '<div class="tg-search__count">找到 0 篇</div>' +
        TG.ui.empty({
          icon: 'i-search',
          title: '没有找到「' + kw + '」',
          desc: '换个词，或去书库按分类看',
          action: { label: '打开书库', action: 'to-library' }
        });
    }
    return '<div class="tg-search__count">找到 ' + items.length + ' 篇 · 关键词「' + esc(kw) + '」</div>' +
      '<div class="tg-list">' + items.map(function (item) {
        return ui.row.c(item, { kw: kw });
      }).join('') + '</div>';
  }

  function runSearch() {
    if (!searchBody || !searchInput) return;
    const kw = String(searchInput.value || '').trim();
    searchBody.innerHTML = kw ? resultsHTML(kw) : idleHTML();
    if (!kw || !addonSearchOn()) return;
    // 输入防抖后仍可能并发：_seq 保证只有最后一次输入的结果能落到 DOM。
    const seq = ++siteSearchSeq;
    TG.search.search(kw, 1).then(function (env) {
      if (seq !== siteSearchSeq || !searchBody || !searchInput) return;
      if (String(searchInput.value || '').trim() !== kw || !addonSearchOn()) return;
      TG.search.renderResults(searchBody, kw, env);
    });
  }

  const onInput = U.debounce(function () {
    runSearch();
  }, 200);

  function openSearch() {
    const el = ui.layer('search');
    if (!el) return;
    el.innerHTML = '<div class="tg-search">' +
      '<div class="tg-search__bar">' +
        '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="search">' + icon('i-back') + '</button>' +
        '<div class="tg-search__field">' + icon('i-search') +
          '<input class="tg-search__input" id="searchInput" type="search" autocomplete="off" placeholder="搜索故事标题或内容" aria-label="搜索故事标题或内容" />' +
        '</div>' +
        '<button class="tg-iconbtn" type="button" aria-label="清空" data-action="search-clear">' + icon('i-close') + '</button>' +
      '</div>' +
      '<div class="tg-search__body" data-ref="searchBody"></div>' +
      '</div>';
    searchInput = el.querySelector('#searchInput');
    searchBody = el.querySelector('[data-ref="searchBody"]');
    if (searchInput) {
      searchInput.addEventListener('input', onInput);
      searchInput.addEventListener('change', function () {
        pushRecent(searchInput.value);
      });
    }
    ui.stack.push('search');
    searchBody.innerHTML = idleHTML();
    U.raf(function () {
      if (searchInput) searchInput.focus();
    });
  }

  /* ==========================================================================
   * 消息通知（层 message）
   * ========================================================================== */

  let msgSeq = 0;
  /** 当前消息批次（applyToRows 后的行，带 _readKey / _localRead）。 */
  let msgRows = [];

  /**
   * TODOS T02 评论定位白名单：只有这两类的 post_id 是评论 id。
   * 架构师真实样本实测（2026-12-16）：comment_up/down 的 post_id=101734
   * == getTopicCommentList 的 comment_ID=101734；其它类型（如
   * comment_to_post_reply 的 post_id=131687）是帖子 id，一律不传，避免错位高亮。
   * 集中一处定义，便于将来站点改版时扩展。
   */
  const ANCHOR_TYPES = ['comment_up', 'comment_down'];

  /**
   * 从消息行解析可交给 TG.reader.open 的数字文章 id（设计 §5 Q2，顺序固定）：
   *   1. post.link 必须是 http(s)；
   *   2. 依次尝试 /<digits>.html → ?p/id/post_id=<digits> → /archives/<digits>；
   *   3. 未命中时仅当 post_id 是 ≥3 位纯数字才作为兜底 id；
   *   4. 全失败返回 ''，由调用方走系统浏览器兜底或 toast。
   * @param {Object} row
   * @returns {string} 数字 id 字符串或空串
   */
  function resolveArticleId(row) {
    const m = row && typeof row === 'object' ? row : {};
    const post = m.post && typeof m.post === 'object' ? m.post : {};
    const link = typeof post.link === 'string' ? post.link.trim() : '';
    if (/^https?:\/\//i.test(link)) {
      const patterns = [
        /\/(\d+)\.html(?:[?#]|$)/,
        /[?&](?:p|id|post_id)=(\d+)/,
        /\/archives\/(\d+)/
      ];
      for (let i = 0; i < patterns.length; i += 1) {
        const match = patterns[i].exec(link);
        if (match && match[1]) return match[1];
      }
    }
    const pid = String(m.post_id == null ? '' : m.post_id);
    return /^\d{3,}$/.test(pid) ? pid : '';
  }

  /**
   * 按 remaining() 刷新「一键已读」按钮可用态（Q4：无未读时置灰禁用，按钮常驻）。
   * @param {HTMLElement} btn
   */
  function syncMsgReadAllBtn(btn) {
    if (!btn) return;
    const left = (TG.msgread && typeof TG.msgread.remaining === 'function')
      ? TG.msgread.remaining() : 0;
    const off = !(left > 0);
    btn.disabled = off;
    btn.setAttribute('aria-disabled', off ? 'true' : 'false');
    btn.classList.toggle('is-disabled', off);
  }

  /** 无有效 rows（加载失败 / 未登录 / 模块缺失）时强制置灰「一键已读」。 */
  function disableMsgReadAllBtn(btn) {
    if (!btn) return;
    btn.disabled = true;
    btn.setAttribute('aria-disabled', 'true');
    btn.classList.add('is-disabled');
  }

  /** 移除某条卡片上的单条红点（class + dot 节点）。 */
  function clearMsgItemDot(node) {
    if (!node || !node.classList) return;
    node.classList.remove('is-unread');
    const dot = node.querySelector('.tg-msg__dot');
    if (dot && dot.parentNode) dot.parentNode.removeChild(dot);
  }

  /**
   * 站点消息正文模板渲染。
   * 只替换白名单 ${key}，未知键替空串；替换后的整段统一 HTML 转义，杜绝注入。
   * 标题不要按 type 硬编码中文：实测 post_up 的 type_text 是「连续签到奖励」。
   * @param {Object} item 站点原始消息项
   * @returns {string} 已转义的正文 HTML 文本
   */
  function renderMsg(item) {
    const m = item && typeof item === 'object' ? item : {};
    const fromList = Array.isArray(m.from) ? m.from : [];
    const from = fromList.length ? fromList[0] : null;
    const post = m.post && typeof m.post === 'object' ? m.post : {};
    const map = {
      from: (from && (from.name || from.display_name)) || '站点',
      post_id: String(post.title || m.post_id || ''),
      gold_page: String(m.post_id || '')
    };
    // 站点真实样本字段是 msg（占位符 ${from}/${post_id}/${gold_page} 就在其中）；
    // 其余候选只为兼容改版，不能漏掉 msg，否则通知正文整片空白。
    const tpl = String(
      m.msg || m.content || m.message || m.text || m.description || m.excerpt || m.template || ''
    );
    return esc(tpl.replace(/\$\{([A-Za-z_]\w*)\}/g, function (all, key) {
      return Object.prototype.hasOwnProperty.call(map, key) ? String(map[key]) : '';
    }));
  }

  /** 单条通知卡片。链接只认站点 post.link，绝不自己拼 URL。 */
  function msgItemHTML(item, index) {
    const m = item && typeof item === 'object' ? item : {};
    const fromList = Array.isArray(m.from) ? m.from : [];
    const from = fromList.length && fromList[0] ? fromList[0] : {};
    const post = m.post && typeof m.post === 'object' ? m.post : {};
    // 只认站点 post.link 且必须是 http(s)：不自行拼 URL，也不放行 javascript:/intent://。
    const rawLink = typeof post.link === 'string' ? post.link.trim() : '';
    const link = /^https?:\/\//i.test(rawLink) ? rawLink : '';
    const date = m.date && typeof m.date === 'object' ? m.date : {};
    const when = [date.day, date.time].filter(Boolean).map(String).join(' ');
    // 稳定键由 msgread 统一生成；本地已读时不输出红点（单条 / 一键 / 重开共用同一口径）。
    const key = (TG.msgread && typeof TG.msgread.keyOf === 'function')
      ? TG.msgread.keyOf(m, index) : '';
    const localRead = m._localRead === true || (!!key && TG.msgread && TG.msgread.isRead(key));
    const unread = (String(m.read) === '0' && !localRead) ? ' is-unread' : '';
    const keyAttr = ' data-msg-key="' + esc(key) + '"';
    // 站点 from[0] 同时给 avatar 与 avatar_webp，webp 优先（与项目其它头像口径一致）。
    const avatarUrl = from.avatar_webp || from.avatar || '';
    const avatarHTML = avatarUrl
      ? '<img class="tg-msg__ava" src="' + esc(avatarUrl) + '" alt="" loading="lazy">'
      : '<span class="tg-msg__ava tg-msg__ava--ph">' + esc(String(from.name || '站').slice(0, 1)) + '</span>';
    return '<' + (link
      ? 'a class="tg-msg__item' + unread + '"' + keyAttr + ' data-msg-link="' + esc(link) + '" href="' + esc(link) + '" target="_blank" rel="noopener noreferrer"'
      : 'div class="tg-msg__item' + unread + '"' + keyAttr) + '>' +
      avatarHTML +
      '<span class="tg-msg__main">' +
        '<span class="tg-msg__head">' +
          '<b class="tg-msg__type">' + esc(m.type_text || '通知') + '</b>' +
          (from.name ? '<span class="tg-msg__from">' + esc(from.name) + '</span>' : '') +
          (when ? '<time class="tg-msg__time">' + esc(when) + '</time>' : '') +
        '</span>' +
        '<span class="tg-msg__text">' + renderMsg(m) + '</span>' +
      '</span>' +
      (unread ? '<i class="tg-msg__dot" aria-label="未读"></i>' : '') +
      '</' + (link ? 'a' : 'div') + '>';
  }

  /**
   * 打开消息通知层。数据走 TG.api.message.list() → /api/call(getUserMessage)。
   * 站点没有「标记已读」端点，已读态全部由 TG.msgread 在本会话内维护，不发任何写请求。
   */
  function openMessage() {
    const el = ui.layer('message');
    if (!el) return;
    const seq = ++msgSeq;
    el.innerHTML = '<div class="tg-msg">' +
      '<div class="tg-msg__bar">' +
        '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="message">' + icon('i-back') + '</button>' +
        '<span class="tg-msg__title">消息通知</span>' +
        '<button class="tg-msg__readall is-disabled" type="button" data-action="msg-read-all" disabled aria-disabled="true">一键已读</button>' +
      '</div>' +
      '<div class="tg-msg__body" data-ref="msgBody">' + ui.skeleton('topic') + '</div>' +
      '</div>';
    const body = el.querySelector('[data-ref="msgBody"]');
    const readAllBtn = el.querySelector('[data-action="msg-read-all"]');
    msgRows = [];
    ui.stack.push('message');

    // 点击条目：点击即已读（Q5）→ 按 post.post_type 分流：
    // circle → 圈子详情层（不 pop message 层）；post → reader.open；无 link 通知 → toast。
    if (body) {
      body.addEventListener('click', function (ev) {
        let node = ev.target;
        while (node && node !== body && !(node.getAttribute && node.getAttribute('data-msg-key'))) {
          node = node.parentNode;
        }
        const key = node && node.getAttribute ? node.getAttribute('data-msg-key') : '';
        if (!key) return;
        ev.preventDefault();
        // Q5：无论最终是 reader、系统浏览器还是 toast 失败，点击都算已读。
        if (TG.msgread && typeof TG.msgread.markRead === 'function') TG.msgread.markRead(key);
        clearMsgItemDot(node);
        syncMsgReadAllBtn(readAllBtn);

        let row = null;
        for (let i = 0; i < msgRows.length; i += 1) {
          if (TG.msgread.keyOf(msgRows[i], i) === key) { row = msgRows[i]; break; }
        }
        if (!row) {
          TG.toast('暂时无法打开该帖子', 'warn');
          return;
        }
        const post = row.post && typeof row.post === 'object' ? row.post : {};
        const d = row.date && typeof row.date === 'object' ? row.date : {};
        const rawLink = typeof post.link === 'string' ? post.link.trim() : '';
        const link = /^https?:\/\//i.test(rawLink) ? rawLink : '';
        const postType = String(post.post_type == null ? '' : post.post_type).trim().toLowerCase();
        const rawPid = String(row.post_id == null ? '' : row.post_id).trim();

        if (postType === 'circle') {
          // 圈子帖 id 只信 link（"认同/不认同评论"的 post_id 是评论 id，与帖子 id 不同源）；
          // 仅当 link 里没有 circle/<id>.html 时才用数字 post_id 兜底。
          const circleMatch = /\/circle\/(\d+)\.html(?:[?#]|$)/i.exec(link);
          const circleId = (circleMatch && circleMatch[1]) ||
            (/^\d+$/.test(rawPid) && rawPid !== '0' ? rawPid : '');
          if (!circleId) {
            TG.toast('这条动态暂时无法打开', 'warn');
            return;
          }
          // circle 层 z-index 高于 message：不 pop，关闭详情后自然回到消息列表。
          try {
            if (TG.circle && typeof TG.circle.openTopic === 'function') {
              // TODOS T02：仅 comment_up / comment_down 的 post_id 是评论 id。
              // markRead / 清红点 / 同步按钮三行在前面已原样执行，定位不触碰 msgread.js。
              const msgType = String(row.type == null ? '' : row.type).trim().toLowerCase();
              if (ANCHOR_TYPES.indexOf(msgType) >= 0 && rawPid && rawPid !== '0' &&
                  typeof TG.circle.openTopicAnchored === 'function') {
                TG.circle.openTopicAnchored(circleId, rawPid);
              } else {
                TG.circle.openTopic(circleId);
              }
            } else {
              TG.toast('打开圈子动态失败，请稍后重试', 'warn');
            }
          } catch (err) {
            TG.toast('打开圈子动态失败，请稍后重试', 'warn');
          }
          return;
        }

        // 签到奖励 / 被关注 / 举报处理等：无 link、无 post_type，明确提示不跳转。
        if (!link && !postType) {
          TG.toast('这条通知无需跳转');
          return;
        }

        // 文章（post）及非 circle 链接：沿用原 registerEphemeral → reader.open 路径。
        const id = resolveArticleId(row);
        if (id) {
          try {
            if (TG.data && typeof TG.data.byId === 'function' && !TG.data.byId(id) &&
                typeof TG.data.registerEphemeral === 'function') {
              TG.data.registerEphemeral({
                id: id,
                title: String(post.title || row.type_text || '帖子'),
                url: String(post.link || ''),
                date: [d.day, d.time].filter(Boolean).map(String).join(' ')
              });
            }
            if (TG.reader && typeof TG.reader.open === 'function') TG.reader.open(id);
            else TG.toast('打开帖子失败，请稍后重试', 'warn');
          } catch (err) {
            TG.toast('打开帖子失败，请稍后重试', 'warn');
          }
          return;
        }
        if (link) {
          try {
            window.open(link, '_blank', 'noopener');
          } catch (err) {
            /* 老 WebView 可能拒绝 window.open：保留 <a> 的默认行为 */
          }
        } else {
          TG.toast('这条通知无需跳转');
        }
      });
    }

    if (!TG.api || !TG.api.message || typeof TG.api.message.list !== 'function') {
      if (body) body.innerHTML = ui.empty({ icon: 'i-chat', title: '当前版本不支持消息通知', desc: '请升级到最新版' });
      disableMsgReadAllBtn(readAllBtn);
      return;
    }
    TG.api.message.list().then(function (env) {
      if (seq !== msgSeq || !body) return;
      if (!env || !env.ok) {
        const msg = (env && env.message) || '消息加载失败';
        body.innerHTML = ui.empty({
          icon: 'i-chat',
          title: /登录|请先/.test(msg) ? '登录后查看消息' : '消息暂时加载不出来',
          desc: msg
        });
        disableMsgReadAllBtn(readAllBtn);
        return;
      }
      const data = env.data || {};
      const rows = Array.isArray(data.rows) ? data.rows : [];
      // 先 adopt 重算角标，再 applyToRows 生成带本地已读态的展示行。
      if (TG.msgread && typeof TG.msgread.adopt === 'function') {
        TG.msgread.adopt(rows, data.unread);
        msgRows = TG.msgread.applyToRows(rows);
      } else {
        msgRows = rows;
      }
      body.innerHTML = msgRows.length
        ? msgRows.map(msgItemHTML).join('')
        : ui.empty({ icon: 'i-chat', title: '暂无消息', desc: '有新通知时会显示在这里' });
      syncMsgReadAllBtn(readAllBtn);
    }).catch(function () {
      if (seq !== msgSeq || !body) return;
      body.innerHTML = ui.empty({ icon: 'i-chat', title: '消息暂时加载不出来', desc: '请稍后再试' });
      disableMsgReadAllBtn(readAllBtn);
    });
  }

  /* ==========================================================================
   * 作者页（层 40）
   * ========================================================================== */

  /**
   * 打开作者主页。
   * @param {string} key 作者标识（文章体系 slug，或圈子作者数字 id）
   * @param {?{name:string, avatar?:string, siteId?:number, link?:string, lv?:string,
   *          vip?:string, source?:string}} [preset]
   *   可选：圈子作者的本地资料。有 siteId 走双源核验；无 siteId（name-hash）零请求降级。
   *   非 preset（文章页 slug）沿用既有 /api/author/<slug> 路径，零新增请求。
   */
  function openAuthor(key, preset) {
    const el = ui.layer('author');
    if (!el) return;
    const usePreset = !!(preset && typeof preset === 'object' && preset.name);
    // 只有 source:'circle' 且带数字 siteId 的 preset 才允许网络核验；
    // 其余（name-hash / 非 circle 来源）一律零请求降级，绝不按昵称猜。
    const circleVerified = usePreset && U.num(preset.siteId) > 0 && preset.source === 'circle';
    // preset 模式：用 preset 构造 author 基线，posts 恒空，绝不落到 !author 空壳分支。
    const author = usePreset
      ? { name: String(preset.name), avatar: String(preset.avatar || ''), url: '', bio: '', posts: [] }
      : TG.data.authorOf(key);
    // 标记当前层的作者，避免异步身份回包落到后来打开的其他作者页上
    el.dataset.authorKey = String(key || '');
    if (TG.profile && typeof TG.profile.ensureBadgeStyle === 'function') {
      TG.profile.ensureBadgeStyle();
    }
    const bar = '<div class="tg-bar">' +
      '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="author">' + icon('i-back') + '</button>' +
      '<div class="tg-bar__title">作者主页</div>' +
      (author && author.url
        ? '<a class="tg-iconbtn" href="' + esc(author.url) + '" target="_blank" rel="noopener noreferrer" aria-label="在浏览器打开作者主页">' + icon('i-link') + '</a>'
        : '<span class="tg-iconbtn is-placeholder" aria-hidden="true"></span>') +
      '</div>';

    if (!author) {
      el.innerHTML = bar + '<div class="tg-layer__body">' + ui.empty({
        icon: 'i-user',
        title: '这位作者暂无收录文章',
        desc: '内容同步后会出现'
      }) + '</div>';
    } else {
      const bio = author.bio
        ? '<div class="tg-authorbio is-clamp" data-ref="bio">' + esc(author.bio) + '</div>' +
          '<button class="tg-authorbio__more" type="button" data-action="bio-more">展开</button>'
        : '';
      // 昵称取 authorOf().name（文章体系）或 preset.name（圈子体系），不展示 uid/slug。
      // 认证 / 称号 / 等级由 /api/author/<key> 异步补齐，字段缺失时不渲染空壳。
      const displayName = String(author.name || author.key || '');
      // T04：拓展包开启且能确定数字站点 id 时才渲染关注入口；
      // 拿不到数字 id 绝按昵称猜账号（作者防串号基线）。
      const siteId = (function () {
        if (usePreset && preset && /^\d+$/.test(String(preset.siteId || ''))) return String(preset.siteId);
        if (author && /^\d+$/.test(String(author.siteId || author.wp_id || author.id || ''))) {
          return String(author.siteId || author.wp_id || author.id);
        }
        return '';
      })();
      const followSlot = (TG.addon && typeof TG.addon.on === 'function' && TG.addon.on() &&
        siteId && TG.follow && typeof TG.follow.buttonHTML === 'function')
        ? '<div class="tg-authorcard__actions" data-ref="authorFollowSlot">' +
          TG.follow.buttonHTML(siteId) + '</div>'
        : '';
      // 非 preset（文章页）沿用原样渲染，行为零变化；preset（圈子作者）posts 恒空，
      // 用占位文案替代「共 0 篇」空列表，并去掉副标题里的篇数。
      let postsSection;
      let subText;
      if (usePreset) {
        postsSection = '<div class="tg-sec__head"><h2 class="tg-sec__title">他的文章</h2></div>' +
          '<div class="tg-authorhead__noarticles">TA 暂无收录文章</div>';
        subText = esc(displayName);
      } else {
        subText = esc(displayName) + ' · 共 ' + author.posts.length + ' 篇';
        postsSection = '<div class="tg-sec__head"><h2 class="tg-sec__title">他的文章</h2>' +
          '<span class="tg-sec__count">' + author.posts.length + ' 篇</span></div>' +
          '<div class="tg-list">' + author.posts.map(function (item) {
            return ui.row.c(item);
          }).join('') + '</div>';
      }
      el.innerHTML = bar +
        '<div class="tg-layer__body">' +
          authorCoverHTML(author.avatar) +
          '<div class="tg-authorhead">' +
            ui.avatar(displayName, author.avatar, 'tg-avatar--72') +
            '<div class="tg-authorhead__main">' +
              '<div class="tg-authorhead__name" data-ref="authorName">' + esc(displayName) + '</div>' +
              '<div class="tg-account__badges" data-ref="authorBadges"></div>' +
              '<div class="tg-authorhead__sub" data-ref="authorSub" data-count="' + author.posts.length + '">' +
                subText +
              '</div>' +
            '</div>' +
            followSlot +
          '</div>' +
          bio +
          '<div class="tg-authorhead__hr"></div>' +
          postsSection +
        '</div>';
      bindAuthorCover(el);
    }
    ui.stack.push('author');
    if (followSlot && siteId && TG.follow && typeof TG.follow.patchFromAuthor === 'function') {
      TG.follow.patchFromAuthor(siteId);
    }
    if (!usePreset) {
      // 文章作者（slug）：既有 /api/author/<key> 路径，零新增请求。
      fetchAuthorIdentity(String(key || ''), el);
    } else if (circleVerified) {
      // 圈子作者且带数字 siteId：按 user_id 双源核验，任何闸门不过都诚实降级。
      fetchCircleAuthorIdentity(preset, el);
    } else {
      // 无 siteId 的 name-hash preset：零请求直接降级，绝按昵称猜身份。
      insertAuthorNotice(el, '该作者身份信息有限');
    }
  }

  /* ==========================================================================
   * 登录（层 80）
   * ========================================================================== */

  let pending = null;
  let authBusy = false;

  function authHTML(reasonText) {
    return '<div class="tg-auth">' +
      '<div class="tg-auth__panel">' +
        '<button class="tg-iconbtn tg-auth__close" type="button" aria-label="关闭" data-action="close" data-layer="auth">' + icon('i-close') + '</button>' +
        '<div class="tg-auth__seal" aria-hidden="true">灵</div>' +
        '<h2 class="tg-auth__title">登录中国灵异网</h2>' +
        '<p class="tg-auth__note">账号只发往 talkghost.com</p>' +
        (reasonText ? '<p class="tg-auth__reason">' + esc(reasonText) + '</p>' : '') +
        '<form class="tg-auth__form" novalidate>' +
          '<label class="tg-field">' +
            '<span class="tg-field__label">邮箱 / 用户名</span>' +
            '<input class="tg-input" id="authUser" type="text" autocomplete="username" required />' +
          '</label>' +
          '<label class="tg-field">' +
            '<span class="tg-field__label">密码</span>' +
            '<input class="tg-input" id="authPass" type="password" autocomplete="current-password" required />' +
          '</label>' +
          '<div class="tg-auth__err" role="alert"></div>' +
          '<button class="tg-btn tg-btn--primary tg-btn--block" type="submit">登录并同步</button>' +
        '</form>' +
        '<button class="tg-btn tg-btn--ghost tg-btn--block tg-auth__qq" type="button" data-action="qq-login">使用 QQ 登录</button>' +
        '<p class="tg-auth__foot">若站点要求验证码，请先在网页端完成</p>' +
        '<p class="tg-auth__foot">登录后 30 天内免登录；密码不保存，仅本机保留站点会话。</p>' +
      '</div>' +
      '</div>';
  }

  function openAuth(opts) {
    const el = ui.layer('auth');
    if (!el) return;
    pending = opts || null;
    authBusy = false;
    el.innerHTML = authHTML(pending && pending.reason ? pending.reason : '');
    const form = el.querySelector('.tg-auth__form');
    if (form) form.addEventListener('submit', onSubmitAuth);
    const qqBtn = el.querySelector('[data-action="qq-login"]');
    if (qqBtn) qqBtn.addEventListener('click', onQqLogin);
    ui.stack.push('auth');
    U.raf(function () {
      const input = el.querySelector('#authUser');
      if (input) input.focus();
    });
  }

  /**
   * QQ 网页授权：交给原生拉起独立 WebView 完成站点自己的 QQ 登录；
   * 拿到的 b2_token 由 MainActivity 回调 TG.onQqLoginToken 建会话。
   * 桥不可用（桌面浏览器 / 老安装包）时只提示，不崩、不伪装成功。
   */
  function onQqLogin() {
    if (!window.TGNative || typeof window.TGNative.startQqLogin !== 'function') {
      TG.toast('当前环境不支持 QQ 登录，请用账号密码', 'warn');
      return;
    }
    try {
      window.TGNative.startQqLogin();
    } catch (err) {
      TG.toast('无法打开 QQ 登录页，请重试', 'warn');
    }
  }

  function onSubmitAuth(ev) {
    ev.preventDefault();
    if (authBusy) return;
    const el = ui.layer('auth');
    const user = el.querySelector('#authUser');
    const pass = el.querySelector('#authPass');
    const err = el.querySelector('.tg-auth__err');
    const btn = el.querySelector('button[type="submit"]');
    if (!user || !pass || !btn) return;
    if (!user.value.trim() || !pass.value) {
      if (err) err.textContent = '请输入账号和密码';
      return;
    }
    authBusy = true;
    btn.disabled = true;
    btn.textContent = '登录中…';
    if (err) err.textContent = '';
    TG.api.login(user.value, pass.value).then(function (env) {
      authBusy = false;
      if (!env.ok) {
        btn.disabled = false;
        btn.textContent = '登录并同步';
        if (err) err.textContent = env.message || '登录失败';
        return;
      }
      const payload = env.data || {};
      TG.state.set({
        session: {
          ok: true,
          user: payload.user || null,
          expiresAt: payload.expiresAt || ''
        }
      });
      TG.bus.emit('tg:session', TG.state.get('session'));
      ui.stack.pop();
      TG.toast('登录成功');
      // 3.0.5：登录回调已移除 ttsPreload —— 3.0.4 在这里触发 63MB ONNX 模型加载，
      // native OOM 会直接杀掉主进程（用户实测「登录也闪退」）。朗读改为首次点击时
      // 由原生三层引擎按需处理：本地隔离进程 / 云端合成 / 系统语音，登录阶段零模型加载。
      const replay = pending && typeof pending.replay === 'function' ? pending.replay : null;
      pending = null;
      if (replay) setTimeout(replay, 260);
    });
  }

  /* ==========================================================================
   * 底部面板（层 70）
   * ========================================================================== */

  function sheetShell(title, body) {
    return '<div class="tg-sheet" role="document">' +
      '<div class="tg-sheet__grab" aria-hidden="true"></div>' +
      '<div class="tg-sheet__head">' +
        '<span class="tg-sheet__title">' + esc(title) + '</span>' +
        '<button class="tg-iconbtn" type="button" aria-label="关闭" data-action="close" data-layer="sheet">' + icon('i-close') + '</button>' +
      '</div>' +
      '<div class="tg-sheet__body">' + body + '</div>' +
      '</div>';
  }

  function fontRow(scale) {
    return '<div class="tg-fontrow">' +
      '<button class="tg-fontrow__step" type="button" data-action="font-dec" aria-label="减小字号">A−</button>' +
      '<span class="tg-fontrow__value">' + Math.round(scale * 100) + '%</span>' +
      '<button class="tg-fontrow__step" type="button" data-action="font-inc" aria-label="增大字号">A+</button>' +
      '</div>';
  }

  /* --------------------------------------------------------------------------
   * 阅读背景照片状态（面板内同步展示，真实值由 TG.media 异步校准）
   *   photoReady —— 是否已存有照片（先读 localStorage 老值做初值，避免首帧闪「未设置」）
   *   photoThumb —— 缩略图 dataURL（96px/JPEG，几 KB，存在 localStorage，不进 IDB 大对象）
   * ------------------------------------------------------------------------ */

  let photoReady = !!TG.store.get('bg_photo', '');
  let photoThumb = String(TG.store.get('bg_photo_thumb', '') || '');

  function prefsBody() {
    const p = TG.state.get('prefs');
    const bgModes = [
      { key: 'default', label: '默认' },
      { key: 'clear', label: '清晰' },
      { key: 'photo', label: '照片' }
    ];
    return '<div class="tg-sheet__group">' +
        '<div class="tg-sheet__label">主题</div>' +
        '<div class="tg-sheet__opts">' +
          '<button class="tg-sheet__opt' + (p.theme === 'dark' ? ' is-active' : '') + '" type="button" data-action="sheet-theme" data-theme="dark">暗色</button>' +
          '<button class="tg-sheet__opt' + (p.theme === 'light' ? ' is-active' : '') + '" type="button" data-action="sheet-theme" data-theme="light">日间</button>' +
        '</div>' +
      '</div>' +
      '<div class="tg-sheet__group">' +
        '<div class="tg-sheet__label">界面字号（正文与全局 UI）</div>' +
        fontRow(p.fontScale) +
      '</div>' +
      '<div class="tg-sheet__group">' +
        '<div class="tg-sheet__label">阅读背景</div>' +
        '<div class="tg-sheet__opts">' + bgModes.map(function (mode) {
          return '<button class="tg-sheet__opt' + (p.bg === mode.key ? ' is-active' : '') + '" type="button" data-action="bg-mode" data-bg="' + mode.key + '">' + mode.label + '</button>';
        }).join('') + '</div>' +
        '<div class="tg-sheet__row">' +
          (photoReady && photoThumb ? '<img class="tg-sheet__thumb" src="' + esc(photoThumb) + '" alt="" />' : '') +
          '<button class="tg-sheet__link" type="button" data-action="bg-pick">选择照片</button>' +
          '<span class="tg-sheet__hint">' + (photoReady ? '已设置' : '未设置') + '</span>' +
          (photoReady ? '<button class="tg-sheet__link is-danger" type="button" data-action="bg-clear">清除</button>' : '') +
        '</div>' +
        '<input type="file" id="bgUpload" accept="image/*" hidden />' +
      '</div>';
  }

  /* ---- 阅读背景照片：先压缩再存 IndexedDB（IDB 无 5MB 配额，但仍压到 ~1.6MB 控内存） ---- */

  /** dataURL 长度上限（约 2.2M 字符 ≈ 1.6MB 二进制），IndexedDB 完全放得下。 */
  const PHOTO_MAX_LEN = Math.round(2.2 * 1024 * 1024);
  /** 硬上限：所有档位都超限时最多接受 3M 字符，再大就判失败，避免把 WebView 拖死。 */
  const PHOTO_HARD_MAX_LEN = 3 * 1024 * 1024;
  /** 逐级降级：先 1920px/q0.82，仍过长则缩小尺寸并降质，保证低配机上也能存下。 */
  const PHOTO_TIERS = [
    { edge: 1920, q: 0.82 },
    { edge: 1600, q: 0.7 },
    { edge: 1280, q: 0.6 },
    { edge: 1024, q: 0.5 }
  ];
  /** 面板缩略图边长（px）。 */
  const PHOTO_THUMB_EDGE = 96;

  /**
   * 用 <canvas> 把已解码图片压成 JPEG dataURL。
   * 按 PHOTO_TIERS 逐级降级直到长度落入 PHOTO_MAX_LEN；全不满足则用最后一个档位的结果，
   * 但必须低于 PHOTO_HARD_MAX_LEN，否则返回 null（由上层提示失败，绝不误报成功）。
   * @param {HTMLImageElement} img 已解码的图片
   * @returns {string|null} 压缩后的 dataURL；无法处理 / 过大返回 null
   */
  function photoDataURL(img) {
    if (!img) return null;
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext ? canvas.getContext('2d') : null;
    if (!ctx) return null;
    let best = null;
    for (let i = 0; i < PHOTO_TIERS.length; i += 1) {
      const tier = PHOTO_TIERS[i];
      const scale = Math.min(1, tier.edge / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      canvas.width = tw;
      canvas.height = th;
      // JPEG 无透明通道：先铺白底，避免透明 PNG 转 JPEG 后发黑
      // （设置 canvas.width/height 会重置上下文状态，所以每档都要重新设色）
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, tw, th);
      ctx.drawImage(img, 0, 0, tw, th);
      let url = '';
      try {
        url = canvas.toDataURL('image/jpeg', tier.q);
      } catch (err) {
        continue;
      }
      if (!url || url.length < 32) continue;
      best = url;
      if (url.length <= PHOTO_MAX_LEN) return url;
    }
    if (best && best.length < PHOTO_HARD_MAX_LEN) return best;
    return null;
  }

  /**
   * 生成面板用的小缩略图（几 KB），存在 localStorage 供下次打开面板同步展示。
   * @param {HTMLImageElement} img 已解码的图片
   * @returns {string} 缩略图 dataURL；失败返回 ''
   */
  function photoThumbURL(img) {
    if (!img) return '';
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return '';
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext ? canvas.getContext('2d') : null;
    if (!ctx) return '';
    const scale = Math.min(1, PHOTO_THUMB_EDGE / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    canvas.width = tw;
    canvas.height = th;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, tw, th);
    try {
      ctx.drawImage(img, 0, 0, tw, th);
      return canvas.toDataURL('image/jpeg', 0.5);
    } catch (err) {
      return '';
    }
  }

  /**
   * 读取图片文件并解码为 <img>（兼容低配 WebView 的 FileReader 路径）。
   * @param {File} file
   * @returns {Promise<HTMLImageElement>}
   */
  function decodePhoto(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onerror = function () { reject(new Error('read')); };
      reader.onload = function () {
        const img = new Image();
        img.onerror = function () { reject(new Error('decode')); };
        img.onload = function () { resolve(img); };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
  }

  /**
   * 存照片：TG.media（IndexedDB）优先，模块缺失时退回 localStorage。
   * @param {string} dataUrl
   * @returns {Promise<boolean>}
   */
  function savePhoto(dataUrl) {
    if (TG.media && typeof TG.media.setPhoto === 'function') {
      return TG.media.setPhoto(dataUrl).then(function (ok) {
        return ok === true;
      });
    }
    return Promise.resolve(TG.store.set('bg_photo', dataUrl) === true);
  }

  /**
   * 异步校准照片状态（每次打开面板都跑一遍）：IDB 里有照片 → 「已设置」+ 缩略图。
   * 状态没变就不重绘，避免面板抖动/循环。
   */
  function syncPhotoState() {
    if (!TG.media || typeof TG.media.getPhoto !== 'function') return;
    TG.media.getPhoto().then(function (url) {
      const has = !!url;
      if (has === photoReady) return;
      photoReady = has;
      if (!has) {
        photoThumb = '';
        TG.store.del('bg_photo_thumb');
      }
      if (ui.stack.top() && ui.stack.top().name === 'sheet') sheets.open('prefs', { replace: true });
    }).catch(function () {
      /* 读失败就按当前状态展示，不打扰用户 */
    });
  }

  function bindBgUpload() {
    const input = document.getElementById('bgUpload');
    if (!input) return;
    const pickBtn = document.querySelector('[data-action="bg-pick"]');
    let busy = false;

    /** 复位忙状态。任何分支都必须走这里，否则 busy 卡住会让后续点击全部变成「没反应」。 */
    function idle() {
      busy = false;
      if (pickBtn) pickBtn.disabled = false;
      try {
        input.value = '';
      } catch (err) {
        /* 老 WebView 偶发抛错，忽略 */
      }
    }

    function pick() {
      if (busy) return;
      // 先清空 value：不清的话「再次选择同一张照片」不会触发 change（用户体感就是点了没反应）
      try {
        input.value = '';
      } catch (err) {
        /* ignore */
      }
      input.click();
    }

    // 显式按钮路径：不依赖 <label for> 的转发行为（各 WebView 对 hidden input 支持不一致）
    if (pickBtn) {
      pickBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        pick();
      });
    }

    input.addEventListener('change', function () {
      if (busy) return;
      const file = input.files && input.files[0];
      if (!file) return; // 用户取消选择
      if (!/^image\//.test(file.type || '')) {
        TG.toast('请选择图片文件', 'warn');
        idle();
        return;
      }
      busy = true;
      if (pickBtn) pickBtn.disabled = true;
      TG.toast('正在处理照片…');
      decodePhoto(file).then(function (img) {
        const dataUrl = photoDataURL(img);
        if (!dataUrl) return { ok: false, thumb: '' };
        return savePhoto(dataUrl).then(function (saved) {
          return { ok: saved === true, thumb: saved === true ? photoThumbURL(img) : '' };
        });
      }).then(function (res) {
        idle();
        // 只有真正落盘成功才改偏好，绝不误报成功
        if (!res.ok) {
          TG.toast('照片保存失败，请换一张更小的图片', 'warn');
          return;
        }
        photoReady = true;
        photoThumb = res.thumb || '';
        if (photoThumb) TG.store.set('bg_photo_thumb', photoThumb);
        TG.prefs.save({ bg: 'photo' });
        TG.toast('背景已更新');
        // 立刻重刷阅读页背景，用户不必重开文章才能看到效果
        if (TG.reader && typeof TG.reader.refreshBg === 'function') TG.reader.refreshBg();
        // 异步压缩期间面板可能已关闭：仅当栈顶仍是 sheet 时才原地重绘（带缩略图）
        if (ui.stack.top() && ui.stack.top().name === 'sheet') {
          sheets.open('prefs', { replace: true });
        }
      }).catch(function () {
        idle();
        TG.toast('照片读取失败，请换一张图片', 'warn');
      });
    });

    // 面板打开时校准真实状态（照片可能存在 IDB 里，同步读不到）
    syncPhotoState();
  }

  const SHEETS = {
    prefs: function () {
      return {
        title: '阅读偏好',
        body: prefsBody(),
        after: bindBgUpload
      };
    },
    font: function () {
      const p = TG.state.get('prefs');
      return {
        title: '界面字号',
        body: '<div class="tg-sheet__group">' + fontRow(p.fontScale) +
          '<div class="tg-sheet__hint">点 A− / A+ 可同步缩放正文与界面文字，范围 85%–130%</div></div>',
        after: null
      };
    },
    about: function () {
      // T02：拓展包开启才预留站点关于正文容器；关闭态 sheet 逐字保持 3.3.9。
      const siteAbout = (TG.addon && typeof TG.addon.on === 'function' && TG.addon.on())
        ? '<div data-ref="siteAbout"></div>'
        : '';
      return {
        title: '关于',
        body: '<div class="tg-sheet__group tg-about">' +
          '<div class="tg-about__seal" aria-hidden="true">灵</div>' +
          '<div class="tg-about__name">中国灵异网 · 夜读</div>' +
          '<div class="tg-about__ver">v2.0 · 零构建 PWA</div>' +
          '<div class="tg-about__foot">内容来自 talkghost.com 公开页面，仅供个人阅读。<br />版权归原作者及原网站所有。</div>' +
          '</div>' + siteAbout,
        after: null
      };
    },
    'logout-confirm': function () {
      return {
        title: '退出登录',
        body: '<div class="tg-sheet__group">' +
          '<div class="tg-sheet__hint">确定要退出当前账号吗？退出后本机不再保留站点会话，需要重新登录。</div>' +
          '<div class="tg-sheet__opts tg-sheet__opts--stack">' +
          '<button class="tg-btn tg-btn--danger tg-btn--block" type="button" data-action="logout-confirm-do">退出登录</button>' +
          '<button class="tg-btn tg-btn--ghost tg-btn--block" type="button" data-action="close" data-layer="sheet">取消</button>' +
          '</div></div>',
        after: null
      };
    },
    'clear-bookmarks': function () {
      const count = TG.data.bookmarks().length;
      return {
        title: '清空收藏',
        body: '<div class="tg-sheet__group">' +
          '<div class="tg-sheet__hint">将移除本地 ' + count + ' 篇收藏（不影响站点收藏）</div>' +
          '<div class="tg-sheet__opts tg-sheet__opts--stack">' +
          '<button class="tg-btn tg-btn--danger tg-btn--block" type="button" data-action="clear-bookmarks-do">清空收藏</button>' +
          '<button class="tg-btn tg-btn--ghost tg-btn--block" type="button" data-action="close" data-layer="sheet">取消</button>' +
          '</div></div>',
        after: null
      };
    }
  };

  const sheets = {
    /**
     * @param {string} kind prefs | font | about | clear-bookmarks
     * @param {{replace?:boolean}} [opts] replace=true 且栈顶已是 sheet 时只重绘、不压栈
     */
    open: function (kind, opts) {
      const el = ui.layer('sheet');
      const build = SHEETS[kind] || SHEETS.prefs;
      const cfg = build();
      if (!el) return;
      const top = ui.stack.top();
      const replace = !!(opts && opts.replace) && !!top && top.name === 'sheet';
      el.innerHTML = sheetShell(cfg.title, cfg.body);
      if (!replace) ui.stack.push('sheet', { kind: kind });
      // after 在 replace 模式下同样执行，保证 file input 每次重绘都重新绑定
      if (typeof cfg.after === 'function') cfg.after();
    }
  };

  /* ==========================================================================
   * 我的发布（层 myposts）
   * ========================================================================== */

  let myPostsSeq = 0;

  /**
   * 从 session.user 解析 /api/author/<key> 的 key：
   * user_code > user_nicename > nicename > slug > code > id；优先非数字 slug，
   * 避免 B2 数字 id 与 WP 作者 id 混淆。
   * @param {Object} user
   * @returns {string}
   */
  function myPostsUserKey(user) {
    const u = user && typeof user === 'object' ? user : {};
    const keys = ['user_code', 'user_nicename', 'nicename', 'slug', 'code', 'id'];
    let numeric = '';
    for (let i = 0; i < keys.length; i += 1) {
      const value = String(u[keys[i]] == null ? '' : u[keys[i]]).trim();
      if (!value) continue;
      if (!/^\d+$/.test(value)) return value;
      if (!numeric) numeric = value;
    }
    return numeric;
  }

  /** 本机发帖留痕（模块缺失时返回空数组，不打扰用户）。 */
  function localMyPosts() {
    return (TG.data && typeof TG.data.myPostsLocal === 'function') ? TG.data.myPostsLocal() : [];
  }

  /**
   * 从 session.user 解析站点数字用户 id（与圈子作者 id 对齐）。
   * 只认 id > user_id > 数字型 user_code；非数字一律返回 0（不拉圈子网络源、不按昵称猜）。
   * @param {Object} user
   * @returns {number}
   */
  function myPostUid(user) {
    const u = user && typeof user === 'object' ? user : {};
    const keys = ['id', 'user_id', 'user_code'];
    for (let i = 0; i < keys.length; i += 1) {
      const value = String(u[keys[i]] == null ? '' : u[keys[i]]).trim();
      if (/^\d+$/.test(value)) {
        const n = Number(value);
        if (n > 0 && isFinite(n)) return n;
      }
    }
    return 0;
  }

  /**
   * 时间戳归一为毫秒：兼容 10 位秒 / 13 位毫秒 / WP 日期串。
   * @param {*} raw
   * @returns {number}
   */
  function myPostSortTs(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return s.length >= 12 ? n : n * 1000;
    }
    const d = U.parseDate(s);
    return d && !isNaN(d.getTime()) ? d.getTime() : 0;
  }

  /**
   * 圈子动态的相对时间文案（unix 秒）。
   * @param {number} ts
   * @returns {string}
   */
  function myPostAgo(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const diff = Math.max(0, Date.now() / 1000 - n);
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
    const d = new Date(n * 1000);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  /**
   * 快讯条目归一（best-effort）：站点无样本，字段按 B2 常见结构取值；
   * 拿不到 id 的行直接跳过（不伪造），调用方据此标 coverage:partial。
   * @param {*} item
   * @returns {Object|null} {id,title,url,date,sortTs,meta,content}
   */
  function normalizeNewsflashRow(item) {
    if (!item || typeof item !== 'object') return null;
    const rawId = item.id == null ? (item.newsflash_id == null ? item.nfid : item.newsflash_id) : item.id;
    const id = String(rawId == null ? '' : rawId).trim();
    if (!id || id === '0') return null;
    const strip = function (v) { return String(v == null ? '' : v).replace(/<[^>]*>/g, '').trim(); };
    const rawDate = item.date == null ? (item.time == null ? item.created_at : item.time) : item.date;
    const title = strip(item.title) || strip(item.content) || strip(item.text).slice(0, 60);
    return {
      id: id,
      title: title || '未命名快讯',
      url: String(item.link || item.url || item.permalink || ''),
      date: String(rawDate == null ? '' : rawDate),
      sortTs: myPostSortTs(rawDate),
      meta: String(item.category_name || item.type_name || ''),
      content: strip(item.content || item.text).slice(0, 200)
    };
  }

  /**
   * 快讯源：POST /api/call → b2/v1/getNewsflashesList（只读白名单，匿名 200）。
   * normalizeCallResult 会把站点 {data:[...],pages} 上抽一层，故兼容数组/两种对象形状。
   * 失败只在本地 catch，绝不拖垮文章/圈子源。
   * @param {number} userId 站点数字 id
   * @returns {Promise<{ok:boolean, rows:Array, coverage:string, error:string, idMissing?:boolean}>}
   */
  function fetchNewsflash(userId) {
    const id = Number(userId) || 0;
    if (!id) return Promise.resolve({ ok: false, rows: [], coverage: 'none', error: '无法定位当前用户 id', idMissing: true });
    if (!(TG.api && typeof TG.api.call === 'function')) {
      return Promise.resolve({ ok: false, rows: [], coverage: 'none', error: '' });
    }
    return TG.api.call('getNewsflashesList', { user_id: id, term: 0, post_paged: 1 }).then(function (env) {
      if (!env || !env.ok) return { ok: false, rows: [], coverage: 'none', error: (env && env.message) || '' };
      const payload = env.data || {};
      let list = [];
      if (Array.isArray(payload)) list = payload;
      else if (Array.isArray(payload.data)) list = payload.data;
      else if (Array.isArray(payload.list)) list = payload.list;
      const rows = [];
      let skipped = 0;
      list.forEach(function (raw) {
        const row = normalizeNewsflashRow(raw);
        if (row) rows.push(row);
        else skipped += 1;
      });
      return {
        ok: true,
        rows: rows,
        coverage: skipped > 0 ? 'partial' : 'full',
        error: '',
        skipped: skipped
      };
    }).catch(function () {
      return { ok: false, rows: [], coverage: 'none', error: '' };
    });
  }

  /**
   * 三源并行拉取：文章（3.3.2）/ 圈子（3.3.3）/ 快讯（本轮）各自 catch，互不影响。
   * @param {string} key /api/author/<key> 的用户标识
   * @param {number} uid 站点数字用户 id（0 = 无法对齐，不拉圈子网络源）
   * @param {number} [wpIdHint] 文章源回填的 WP 数字 id（可选，快讯优先用）
   * @returns {Promise<{articles:Object, circles:Object, newsflashes:Object}>}
   */
  function fetchSources(key, uid, wpIdHint) {
    const articlePromise = (TG.api && TG.api.myPosts && typeof TG.api.myPosts.list === 'function')
      ? TG.api.myPosts.list(key).then(function (env) {
          if (!env) return { ok: false, rows: [], error: '' };
          if (env.status === 401) return { ok: false, rows: [], error: '', auth: true };
          if (env.ok && env.data && Array.isArray(env.data.rows)) {
            return { ok: true, rows: env.data.rows, wpId: String(env.data.wpId || ''), error: '' };
          }
          return { ok: false, rows: [], error: (env.message || '') };
        }).catch(function () {
          return { ok: false, rows: [], error: '' };
        })
      : Promise.resolve({ ok: false, rows: [], error: '' });

    let circlePromise;
    if (!uid || !(TG.circle && typeof TG.circle.listMyTopics === 'function')) {
      circlePromise = Promise.resolve({ ok: false, rows: [], error: '无法定位当前用户 id' });
    } else {
      circlePromise = TG.circle.listMyTopics(uid, { paged: 1, maxPages: 3 }).then(function (res) {
        const r = res || {};
        const rows = Array.isArray(r.rows) ? r.rows : [];
        return {
          ok: rows.length > 0 || !r.error,
          rows: rows,
          coverage: r.coverage || 'partial',
          error: r.error || ''
        };
      }).catch(function () {
        return { ok: false, rows: [], error: '' };
      });
    }
    // 快讯与文/圈并行；uid 缺失但文章源回填了 wpId 时，由 openMyPosts 补一次重试。
    const newsflashPromise = fetchNewsflash(Number(wpIdHint) || Number(uid) || 0);
    return Promise.all([articlePromise, circlePromise, newsflashPromise]).then(function (results) {
      return { articles: results[0], circles: results[1], newsflashes: results[2] };
    });
  }

  /**
   * 多源合并：打 source/local/sortTs，去重（网络优先覆盖本机），按 sortTs 倒序。
   * 第四参 newsflash 默认 []：老三参调用行为与 3.3.3 完全一致（零回归）。
   * @param {Array} articles 文章源行
   * @param {Array} circles 圈子源行（normalizeTopic 结构）
   * @param {Array} locals 本机留痕行
   * @param {Array} [newsflash] 快讯源行（归一后结构）
   * @returns {Array<MyPostRow>}
   */
  function mergeRows(articles, circles, locals, newsflash) {
    const map = new Map();
    function put(row) {
      if (!row || !row.key) return;
      map.set(row.key, row); // 后写覆盖先写：本机先放，网络后放 → 网络优先
    }
    (Array.isArray(locals) ? locals : []).forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      const source = item.source === 'circle' ? 'circle' : 'article';
      const topicId = String(item.topicId || '').trim();
      const id = String(item.id || '').trim();
      const key = source === 'circle'
        ? 'circle:' + (topicId || id)
        : 'article:' + id;
      if (source === 'circle' && !key.slice(7)) return;
      if (source === 'article' && !id) return;
      const ts = source === 'circle'
        ? (myPostSortTs(item.time) || myPostSortTs(item.date))
        : myPostSortTs(item.date);
      put({
        source: source,
        key: key,
        id: id,
        topicId: source === 'circle' ? (topicId || id) : '',
        title: String(item.title || '未命名帖子'),
        url: String(item.url || ''),
        date: source === 'circle' ? myPostAgo(item.time || item.date) : String(item.date || ''),
        sortTs: ts,
        meta: source === 'circle' ? String(item.circleName || '') : String((item.categories || [])[0] || ''),
        content: String(item.content || ''),
        local: true,
        image: String(item.image || '')
      });
    });
    (Array.isArray(articles) ? articles : []).forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      const id = String(item.id || '').trim();
      if (!id) return;
      put({
        source: 'article',
        key: 'article:' + id,
        id: id,
        topicId: '',
        title: String(item.title || '未命名帖子'),
        url: String(item.url || ''),
        date: String(item.date || ''),
        sortTs: myPostSortTs(item.date),
        meta: String((item.categories || [])[0] || ''),
        content: String(item.excerpt || ''),
        local: false,
        image: String(item.image || '')
      });
    });
    (Array.isArray(circles) ? circles : []).forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      const topicId = String(item.topic_id == null ? '' : item.topic_id).trim();
      if (!topicId || topicId === '0') return;
      put({
        source: 'circle',
        key: 'circle:' + topicId,
        id: topicId,
        topicId: topicId,
        title: String(item.title || '未命名动态'),
        url: '',
        date: myPostAgo(item.time),
        sortTs: myPostSortTs(item.time) || myPostSortTs(item.date),
        meta: String(item.circle_name || ''),
        content: String(item.content || ''),
        local: false,
        image: String(item.cover || ((item.images || [])[0]) || '')
      });
    });
    (Array.isArray(newsflash) ? newsflash : []).forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      const id = String(item.id == null ? '' : item.id).trim();
      if (!id || id === '0') return;
      put({
        source: 'newsflash',
        key: 'newsflash:' + id,
        id: id,
        topicId: '',
        title: String(item.title || '未命名快讯'),
        url: String(item.url || ''),
        date: String(item.date || ''),
        sortTs: myPostSortTs(item.date),
        meta: String(item.meta || ''),
        content: String(item.content || ''),
        local: false,
        image: String(item.image || '')
      });
    });
    return Array.from(map.values()).sort(function (a, b) {
      return b.sortTs - a.sortTs;
    });
  }

  /**
   * 列表行：复用 ui.row.c 视觉，action 指向 open-my-post，
   * 带来源标签与分流所需的 data-source / data-id / data-topic-id / data-content。
   * @param {Object} item MyPostRow
   * @returns {string}
   */
  function myPostRowHTML(item) {
    const row = item && typeof item === 'object' ? item : {};
    const source = row.source === 'circle' ? 'circle' : (row.source === 'newsflash' ? 'newsflash' : 'article');
    const srcCls = 'tg-myposts__src--' + source;
    const srcLabel = source === 'circle' ? '圈子' : (source === 'newsflash' ? '快讯' : '文章');
    const tags = '<span class="tg-myposts__src ' + srcCls + '">' + srcLabel + '</span>' +
      (row.local ? '<span class="tg-myposts__src tg-myposts__src--local">本机记录</span>' : '');
    const meta = [row.meta, String(row.date || '')].filter(Boolean).map(String).join(' · ');
    return '<button class="tg-row tg-row--c tg-myposts__row" type="button" data-action="open-my-post"' +
      ' data-source="' + source + '"' +
      ' data-id="' + esc(row.id || '') + '"' +
      ' data-topic-id="' + esc(row.topicId || '') + '"' +
      ' data-content="' + esc(row.content || '') + '"' +
      ' data-title="' + esc(row.title || '帖子') + '"' +
      ' data-url="' + esc(row.url || '') + '"' +
      ' data-date="' + esc(row.date || '') + '">' +
      '<span class="tg-row__main">' +
        '<span class="tg-row__title">' + esc(row.title || '未命名帖子') + '</span>' +
        '<span class="tg-row__meta">' + tags + (meta ? ' ' + esc(meta) : '') + '</span>' +
      '</span>' +
      ui.cover(row, 'tg-cover--c') +
      '</button>';
  }

  /**
   * 四态渲染：loading / guest / empty / error / list（本地兜底带诚实标注）。
   * list 态支持局部提示条：p.notice（源失败）/ p.coveragePartial（仅近期）/ p.local（本机记录）。
   * @param {HTMLElement} body
   * @param {string} state
   * @param {{rows?:Array, local?:boolean, message?:string, notice?:string,
   *          coveragePartial?:boolean, newsflashPartial?:boolean}} [payload]
   */
  function renderMyPostsState(body, state, payload) {
    if (!body) return;
    const p = payload || {};
    if (state === 'loading') {
      body.innerHTML = ui.skeleton('topic');
      return;
    }
    if (state === 'guest') {
      body.innerHTML = ui.empty({
        icon: 'i-login',
        title: '登录后查看我的发布',
        desc: '登录后即可在这里回看自己发布过的帖子',
        action: { label: '登录', action: 'login' }
      });
      return;
    }
    if (state === 'error') {
      body.innerHTML = '<div class="tg-myposts__state">' +
        '<span class="tg-myposts__icon">' + icon('i-refresh') + '</span>' +
        '<div class="tg-myposts__title">我的发布加载失败，请重试</div>' +
        (p.message ? '<div class="tg-myposts__desc">' + esc(p.message) + '</div>' : '') +
        '<button class="tg-btn tg-btn--primary" type="button" data-action="my-posts-retry">重试</button>' +
        '</div>';
      return;
    }
    if (state === 'empty') {
      const emptyNotice = p.notice
        ? '<div class="tg-myposts__notice tg-myposts__notice--warn">' + esc(p.notice) +
          ' <button type="button" data-action="my-posts-retry">重试</button></div>'
        : '';
      body.innerHTML = emptyNotice + ui.empty({
        icon: 'i-text',
        title: '你还没有发布过文章、圈子动态或快讯',
        desc: '发布第一篇故事或第一条圈子动态后，会出现在这里'
      });
      return;
    }
    const rows = Array.isArray(p.rows) ? p.rows : [];
    if (!rows.length) {
      renderMyPostsState(body, 'empty');
      return;
    }
    // 局部提示条：本机记录 / 一类源失败（带重试）/ 圈子仅近期（coverage:partial）
    let notices = '';
    if (p.local) notices += '<div class="tg-myposts__notice">本机记录，仅含本 App 发布</div>';
    if (p.coveragePartial) {
      notices += '<div class="tg-myposts__notice tg-myposts__notice--partial">' +
        '圈子动态仅显示近期内容</div>';
    }
    if (p.newsflashPartial) {
      notices += '<div class="tg-myposts__notice tg-myposts__notice--partial">' +
        '部分快讯数据暂无法完整展示</div>';
    }
    if (p.notice) {
      notices += '<div class="tg-myposts__notice tg-myposts__notice--warn">' + esc(p.notice) +
        ' <button type="button" data-action="my-posts-retry">重试</button></div>';
    }
    body.innerHTML = notices +
      '<div class="tg-list tg-myposts__list">' + rows.map(myPostRowHTML).join('') + '</div>';
  }

  /**
   * 打开「我的发布」列表层（文章 + 圈子 + 快讯三源并行，合并按时间倒序）。
   * 三源独立成功/失败/为空；一源失败只局部提示，不整页报错。本机留痕兜底并诚实标注。
   * seq 防串沿用 3.3.2。
   */
  function openMyPosts() {
    const el = ui.layer('myposts');
    if (!el) return;
    const seq = ++myPostsSeq;
    el.innerHTML = '<div class="tg-bar">' +
      '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="myposts">' + icon('i-back') + '</button>' +
      '<div class="tg-bar__title">我已发布过的帖子</div>' +
      '<span class="tg-iconbtn is-placeholder" aria-hidden="true"></span>' +
      '</div>' +
      '<div class="tg-layer__body tg-myposts" data-ref="mypostsBody"></div>';
    const body = el.querySelector('[data-ref="mypostsBody"]');
    ui.stack.push('myposts');

    const session = TG.state.get('session') || {};
    if (!session.ok || !session.user) {
      renderMyPostsState(body, 'guest');
      return;
    }
    renderMyPostsState(body, 'loading');
    const key = myPostsUserKey(session.user);
    const uid = myPostUid(session.user);

    /** 网络拿不到有效数据：有本机留痕就展示并标注，否则给失败态。 */
    const fallback = function (message) {
      if (seq !== myPostsSeq) return;
      const local = localMyPosts();
      if (local.length) renderMyPostsState(body, 'list', { rows: mergeRows([], [], local), local: true });
      else renderMyPostsState(body, 'error', { message: message || '' });
    };
    if (!key) {
      fallback('');
      return;
    }

    fetchSources(key, uid, Number(session.user.wp_id || session.user.wpId) || 0).then(function (sources) {
      if (seq !== myPostsSeq) return;
      const a = sources.articles || {};
      const c = sources.circles || {};
      let nf = sources.newsflashes || {};
      // 文章源 401：沿用 3.3.2 语义，列表内显示未登录态（不广播 tg:auth-lost）。
      if (a.auth) {
        renderMyPostsState(body, 'guest');
        return;
      }
      const render = function () {
        if (seq !== myPostsSeq) return;
        const aRows = Array.isArray(a.rows) ? a.rows : [];
        const cRows = Array.isArray(c.rows) ? c.rows : [];
        const nRows = Array.isArray(nf.rows) ? nf.rows : [];
        const local = localMyPosts();
        const aOk = !!a.ok;
        const cOk = !!c.ok;
        const nOk = !!nf.ok;

        // 三源全失败：只有本机留痕可展示则标注展示，否则整页 error。
        if (!aOk && !cOk && !nOk) {
          fallback(a.error || c.error || nf.error || '');
          return;
        }
        const merged = mergeRows(aRows, cRows, local, nRows);
        if (!merged.length) {
          // 全空（本机也无留痕）→ 空态；有一源失败则带局部重试提示。
          const emptyNotice = (!aOk || !cOk || !nOk) ? '另一类暂时无法获取，点击重试' : '';
          renderMyPostsState(body, 'empty', { notice: emptyNotice });
          return;
        }
        // 一源失败、其余可用：列表照常渲染可用源，顶部局部提示 + 重试。
        let notice = '';
        if (!aOk || !cOk || !nOk) notice = '另一类暂时无法获取，点击重试';
        renderMyPostsState(body, 'list', {
          rows: merged,
          // 顶部「本机记录」提示仅在整列表都是本机留痕时显示；混排时每行已有本机角标。
          local: local.length > 0 && aRows.length === 0 && cRows.length === 0 && nRows.length === 0,
          coveragePartial: c.coverage === 'partial' && cRows.length > 0,
          newsflashPartial: nf.coverage === 'partial' && nRows.length > 0,
          notice: notice
        });
      };
      // uid 缺失但文章源已回填 wpId：用真实数字 id 补一次快讯（仍独立失败隔离）。
      if (nf.idMissing && Number(a.wpId) > 0) {
        return fetchNewsflash(a.wpId).then(function (retry) {
          nf = retry;
          render();
        });
      }
      render();
      return undefined;
    }).catch(function () {
      fallback('');
    });
  }

  ui.on('my-posts-retry', function () {
    openMyPosts();
  });

  ui.on('open-my-post', function (el) {
    const rawSource = String(el.getAttribute('data-source') || '');
    const source = rawSource === 'circle' ? 'circle' : (rawSource === 'newsflash' ? 'newsflash' : 'article');
    if (source === 'newsflash') {
      // 快讯没有本地详情组件：有站点外链就新窗打开（noopener），否则诚实提示。
      // 绝不交给 article reader / circle 详情，避免「不在本地索引」类报错。
      const link = String(el.getAttribute('data-url') || '').trim();
      if (/^https?:\/\//i.test(link)) {
        try {
          window.open(link, '_blank', 'noopener');
        } catch (err) {
          TG.toast('快讯请前往站点查看', 'warn');
        }
      } else {
        TG.toast('快讯请前往站点查看', 'warn');
      }
      return;
    }
    if (source === 'circle') {
      // 圈子动态走 circle 详情层（z=85 > myposts z=60），不 pop，关闭后自然回到列表。
      const topicId = String(el.getAttribute('data-topic-id') || el.getAttribute('data-id') || '').trim();
      if (!topicId || topicId === '0') {
        TG.toast('这条动态还没同步到站点，暂时打不开详情', 'warn');
        return;
      }
      try {
        if (TG.circle && typeof TG.circle.openTopic === 'function') {
          TG.circle.openTopic(topicId);
        } else {
          TG.toast('打开帖子失败，请稍后重试', 'warn');
        }
      } catch (err) {
        TG.toast('打开帖子失败，请稍后重试', 'warn');
      }
      return;
    }
    // 文章：3.3.2 原路径，零改动（registerEphemeral → pop → reader.open）。
    const id = String(el.getAttribute('data-id') || '').trim();
    if (!/^\d+$/.test(id)) {
      TG.toast('打开帖子失败，请稍后重试', 'warn');
      return;
    }
    // 本地索引未命中先注册 stub，reader.open 才会走到 hydrateBody 拉真实正文。
    if (TG.data && typeof TG.data.byId === 'function' && !TG.data.byId(id) &&
        typeof TG.data.registerEphemeral === 'function') {
      TG.data.registerEphemeral({
        id: id,
        title: el.getAttribute('data-title') || '帖子',
        url: el.getAttribute('data-url') || '',
        date: el.getAttribute('data-date') || ''
      });
    }
    // 层级与 search 相同：不先 pop 会被 myposts 盖住 reader（设计 D5）。
    if (ui.stack.top() && ui.stack.top().name === 'myposts') ui.stack.pop();
    try {
      if (TG.reader && typeof TG.reader.open === 'function') TG.reader.open(id);
      else TG.toast('打开帖子失败，请稍后重试', 'warn');
    } catch (err) {
      TG.toast('打开帖子失败，请稍后重试', 'warn');
    }
  });

  /* ==========================================================================
   * 交互注册
   * ========================================================================== */

  ui.on('open-search', function () {
    openSearch();
  });

  /** 一键已读：纯本地操作，不发任何站点请求（站点无标记已读端点）。 */
  ui.on('msg-read-all', function (el) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    if (!TG.msgread || typeof TG.msgread.markAllRead !== 'function') return;
    TG.msgread.markAllRead(); // 内部写 messageUnread=0，宫格角标由 profile.js 的 sub 即时刷新
    const layerEl = ui.layer('message');
    if (layerEl) {
      const items = layerEl.querySelectorAll('.tg-msg__item.is-unread');
      for (let i = 0; i < items.length; i += 1) clearMsgItemDot(items[i]);
    }
    syncMsgReadAllBtn(el);
    TG.toast('已全部标记为已读');
  });

  ui.on('open-author', function (el) {
    const key = el.getAttribute('data-key') || '';
    // 若该 key 在 preset 注册表里（圈子作者），带上本地资料走直渲染；
    // 文章页的 slug 不在注册表，preset 为 undefined，行为完全兼容旧路径。
    openAuthor(key, authorPresets.get(key));
  });

  ui.on('login', function () {
    openAuth({ reason: '' });
  });

  ui.on('search-clear', function () {
    if (!searchInput) return;
    searchInput.value = '';
    runSearch();
    searchInput.focus();
  });

  ui.on('search-recent', function (el) {
    const kw = el.getAttribute('data-q') || '';
    if (!searchInput) return;
    searchInput.value = kw;
    pushRecent(kw);
    runSearch();
  });

  ui.on('recent-clear', function () {
    TG.store.del('recent_search');
    runSearch();
  });

  ui.on('to-library', function () {
    ui.stack.popAll();
    TG.bus.emit('tg:tab', 'library');
  });

  ui.on('bio-more', function (el) {
    const bio = ui.layer('author') && ui.layer('author').querySelector('[data-ref="bio"]');
    if (bio) bio.classList.remove('is-clamp');
    el.hidden = true;
  });

  ui.on('sheet-theme', function (el) {
    const theme = el.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    TG.prefs.save({ theme: theme });
    sheets.open('prefs', { replace: true });
    TG.toast(theme === 'light' ? '已切换到日间' : '已切换到暗色');
  });

  ui.on('font-dec', function () {
    const p = TG.state.get('prefs');
    TG.prefs.save({ fontScale: U.clamp(p.fontScale - 0.05, 0.85, 1.3) });
    sheets.open('font');
  });

  ui.on('font-inc', function () {
    const p = TG.state.get('prefs');
    TG.prefs.save({ fontScale: U.clamp(p.fontScale + 0.05, 0.85, 1.3) });
    sheets.open('font');
  });

  ui.on('bg-mode', function (el) {
    const bg = el.getAttribute('data-bg') || 'default';
    /** 真正切到照片模式。 */
    const commitPhoto = function () {
      photoReady = true;
      TG.prefs.save({ bg: 'photo' });
      sheets.open('prefs', { replace: true });
    };
    if (bg !== 'photo') {
      TG.prefs.save({ bg: bg });
      sheets.open('prefs', { replace: true });
      return;
    }
    if (photoReady) {
      commitPhoto();
      return;
    }
    // 照片存在 IndexedDB 里，同步判断不了，走异步确认
    if (!TG.media || typeof TG.media.getPhoto !== 'function') {
      if (TG.store.get('bg_photo', '')) commitPhoto();
      else TG.toast('请先选择一张照片');
      return;
    }
    TG.media.getPhoto().then(function (url) {
      if (!url) {
        TG.toast('请先选择一张照片');
        return;
      }
      commitPhoto();
    }, function () {
      TG.toast('请先选择一张照片');
    });
  });

  ui.on('bg-clear', function () {
    photoReady = false;
    photoThumb = '';
    TG.store.del('bg_photo_thumb');
    const afterClear = function () {
      if (TG.reader && typeof TG.reader.refreshBg === 'function') TG.reader.refreshBg();
    };
    if (TG.media && typeof TG.media.delPhoto === 'function') {
      TG.media.delPhoto().then(afterClear, afterClear);
    } else {
      TG.store.del('bg_photo');
      afterClear();
    }
    TG.prefs.save({ bg: 'default' });
    sheets.open('prefs', { replace: true });
    TG.toast('已清除背景照片');
  });

  TG.overlays = {
    search: { open: openSearch },
    author: {
      open: openAuthor,
      /** 圈子作者头像渲染时登记 preset（key 需与元素 data-key 一致）。 */
      registerPreset: registerAuthorPreset
    },
    message: { open: openMessage },
    myPosts: { open: openMyPosts },
    auth: {
      open: openAuth,
      /** QQ 登录成功后消费 openAuth({replay}) 的待重放动作（与密码登录收尾一致）。 */
      consumeReplay: function () {
        const replay = pending && typeof pending.replay === 'function' ? pending.replay : null;
        pending = null;
        if (replay) setTimeout(replay, 260);
      }
    },
    sheets: sheets,
    sheetClose: function () {
      if (ui.stack.top() && ui.stack.top().name === 'sheet') ui.stack.pop();
    }
  };
})(window.TG = window.TG || {});
