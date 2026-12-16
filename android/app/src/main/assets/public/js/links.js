/**
 * links.js — 友情链接（FEATURES2 / R4，拓展包门控）。
 *
 * 数据源（架构师实测 Q4）：GET wp/v2/links?per_page=100&page=1&_embed=1（匿名 200）
 *   · REST link 字段是站内详情页 URL（/links/<id>.html），不含外链地址
 *   · 决策（P0）：点击用系统浏览器 / target=_blank 打开站内详情页，不伪造外链、
 *     不解析详情页 HTML、不碰付费链路；用户在该页自行点「访问网站」跳真正的外部站点
 *   · 标题 title.rendered、描述 content.rendered/excerpt.rendered（走 safeText）、
 *     图标 _embedded['wp:featuredmedia'][0].source_url（失败降级纯文字）
 *
 * 硬约束：关闭态零入口零请求；安全文本/URL 走 TG.normalize；独立类名 .tg-link*。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;
  const N = TG.normalize;

  /** VOTE R2：getLinkVote 并发上限（实测查态接口很轻，但列表一次可十几条，限流防抖）。 */
  const VOTE_CONCURRENCY = 5;

  const TTL = 5 * 60 * 1000;
  let lastMeta = { ok: false, cached: false, message: '', gated: false };

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function gated(fallback) {
    if (on() && TG.api && typeof TG.api.wp === 'function') return null;
    lastMeta = { ok: false, cached: false, message: '', gated: true };
    return Promise.resolve(Object.assign({ ok: false, rows: [], gated: true }, fallback || {}));
  }

  /** 数字安全取值：null/NaN → 0（渲染层不出现 undefined / NaN）。 */
  function num(v) {
    const n = U.num(v);
    return n === null || !isFinite(n) ? 0 : n;
  }

  /**
   * 单条友链归一。
   * @param {Object} raw wp/v2/links 数组项
   * @returns {{id:string,title:string,desc:string,iconUrl:string,detailUrl:string,
   *   isup:boolean,count:number,vote:Object}|null}
   */
  function normalizeLink(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const mediaList = raw._embedded && Array.isArray(raw._embedded['wp:featuredmedia'])
      ? raw._embedded['wp:featuredmedia'] : [];
    const media = mediaList.length ? mediaList[0] : null;
    const rawIcon = media
      ? (media.source_url || (media.media_details && media.media_details.url) || '')
      : (raw.icon || '');
    const title = N.safeText(raw.title);
    if (!title) return null;
    // VOTE R2：wp/v2/links 不带赞态，默认空态；list() 并行取 getLinkVote 后回填。
    const isup = raw.isup === true;
    const count = Math.max(0, num(raw.count));
    return {
      id: N.numId(raw.id),
      title: title,
      desc: N.safeText(raw.content || raw.excerpt),
      iconUrl: N.safeUrl(rawIcon),
      // link 是站内详情页；safeUrl 默认白名单放行 talkghost.com，拒 javascript:/空。
      detailUrl: N.safeUrl(raw.link || (raw.title && raw.title.rendered ? raw.link : '')),
      isup: isup,
      count: count,
      voteUnknown: false,
      vote: { up: count, isset_up: isup }
    };
  }

  /**
   * VOTE R2：并行回填每条友链的赞态/赞数（并发上限 VOTE_CONCURRENCY）。
   * 单项失败只保留空态，不阻塞列表；voteX 自带 10 分钟缓存，重复进入零额外请求。
   * @param {Array<Object>} rows
   * @returns {Promise<Array<Object>>}
   */
  function hydrateVotes(rows) {
    const vx = TG.social && TG.social.voteX;
    if (!on() || !vx || typeof vx.get !== 'function' || !rows.length) {
      return Promise.resolve(rows);
    }
    let cursor = 0;
    function worker() {
      if (cursor >= rows.length) return Promise.resolve();
      const row = rows[cursor];
      cursor += 1;
      return Promise.resolve()
        .then(function () { return vx.get('link', row.id); })
        .then(function (entry) {
          // 无站点真值且无本地缓存：标记为状态未知，整项不渲染按钮（杜绝点了没反应的死按钮）
          if (!entry) { row.voteUnknown = true; return; }
          row.voteUnknown = false;
          row.isup = !!entry.isset_up;
          row.count = Math.max(0, num(entry.up));
          row.vote = { up: row.count, isset_up: row.isup };
        })
        .catch(function () { /* 单条查态失败：保留默认空态，不影响友链展示 */ })
        .then(worker);
    }
    const jobs = [];
    for (let k = 0; k < Math.min(VOTE_CONCURRENCY, rows.length); k += 1) jobs.push(worker());
    return Promise.all(jobs).then(function () { return rows; });
  }

  /**
   * 读取友链列表（一次取全，14 条 < per_page=100）。
   * @returns {Promise<Object>} {ok,rows,cached,message,gated}
   */
  function list() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return TG.api.wp({
      path: 'wp/v2/links',
      method: 'GET',
      body: { per_page: 100, page: 1, _embed: 1 }
    }).then(function (env) {
      if (!env || !env.ok || !Array.isArray(env.data)) throw new Error('links list');
      const rows = env.data.map(normalizeLink).filter(Boolean);
      // VOTE R2：门控开启才并行查态；关闭态 hydrateVotes 直接返回，零额外请求。
      return hydrateVotes(rows).then(function () {
        lastMeta = { ok: true, cached: false, message: '', gated: false };
        TG.store.set('links_list', { at: Date.now(), value: rows });
        return { ok: true, rows: rows, cached: false, message: '', gated: false };
      });
    }).catch(function () {
      const box = TG.store.get('links_list', null);
      const cached = box && Array.isArray(box.value) ? box.value : [];
      lastMeta = {
        ok: cached.length > 0,
        cached: cached.length > 0,
        message: cached.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取友情链接',
        gated: false
      };
      return { ok: cached.length > 0, rows: cached, cached: lastMeta.cached,
        message: lastMeta.message, gated: false };
    });
  }

  /**
   * 用系统浏览器 / 新标签打开站内详情页；javascript:/空 url 一律不跳转。
   * @param {string} url
   * @returns {boolean} 是否发起了跳转
   */
  function openExternal(url) {
    if (!on()) return false;
    const target = N.safeUrl(url);
    if (!target || typeof window === 'undefined' || typeof window.open !== 'function') return false;
    try {
      window.open(target, '_blank', 'noopener,noreferrer');
      return true;
    } catch (err) {
      return false;
    }
  }

  /**
   * VOTE R2：单条友链的点赞按钮。门控关闭 / voteX 不可用 / id 非法一律返回空串，
   * 保证关闭态 linkCardHTML 输出与基线逐字节一致。
   * @param {Object} l 归一后的友链
   * @returns {string}
   */
  function linkVoteHTML(l) {
    if (!on() || !l) return '';
    if (l.voteUnknown) return '';
    const lid = String(l.id || '');
    if (!/^\d+$/.test(lid)) return '';
    const vx = TG.social && TG.social.voteX;
    if (!vx || typeof vx.peek !== 'function') return '';
    const entry = vx.peek('link', lid);
    const pending = !!(entry && entry.pending);
    const up = entry ? Math.max(0, num(entry.up)) : Math.max(0, num(l.count));
    const ison = entry ? !!entry.isset_up : !!l.isup;
    return '<button class="tg-link__vote' + (ison ? ' is-on' : '') + (pending ? ' is-pending' : '') +
      '" type="button" data-action="link-vote" data-lid="' + esc(lid) +
      '" aria-label="' + (ison ? '取消点赞' : '点赞') + '">' +
      '<span class="tg-link__vote-icon">' + icon('i-like') + '</span>' +
      '<span class="tg-link__vote-count">' + (up > 0 ? String(up) : '赞') + '</span>' +
      '</button>';
  }

  /** VOTE R2：投票真值 / 回滚事件驱动友链卡片按钮刷新（纯本地，不发请求）。 */
  function hydrateLinkVotes(root) {
    if (!on()) return;
    const vx = TG.social && TG.social.voteX;
    if (!vx || typeof vx.peek !== 'function') return;
    const box = root || (typeof document !== 'undefined' && document.querySelector
      ? document.querySelector('.tg-link__grid') : null);
    if (!box || typeof box.querySelectorAll !== 'function') return;
    let buttons = [];
    try {
      buttons = Array.prototype.slice.call(box.querySelectorAll('[data-action="link-vote"]'));
    } catch (err) {
      buttons = [];
    }
    for (let i = 0; i < buttons.length; i += 1) {
      const el = buttons[i];
      const lid = String(el.getAttribute && el.getAttribute('data-lid') || '');
      if (!/^\d+$/.test(lid)) continue;
      const entry = vx.peek('link', lid);
      if (!entry) continue;
      const ison = !!entry.isset_up;
      const pending = !!entry.pending;
      if (el.classList) {
        if (ison) el.classList.add('is-on'); else el.classList.remove('is-on');
        if (pending) el.classList.add('is-pending'); else el.classList.remove('is-pending');
      }
      if (el.querySelector) {
        const count = el.querySelector('.tg-link__vote-count');
        if (count && typeof count.textContent !== 'undefined') {
          count.textContent = entry.up > 0 ? String(entry.up) : '赞';
        }
      }
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('aria-label', ison ? '取消点赞' : '点赞');
      }
    }
  }

  /** 单张友链卡：单列块级兄弟，长名/长描述省略，右侧外链箭头。 */
  function linkCardHTML(link) {
    const l = link || {};
    const thumb = l.iconUrl
      ? '<img class="tg-link__thumb" src="' + esc(l.iconUrl) + '" alt="" loading="lazy">'
      : '';
    const jumpable = !!l.detailUrl;
    const attrs = jumpable
      ? ' data-action="link-open" data-url="' + esc(l.detailUrl) + '" role="link" tabindex="0"'
      : '';
    return '<div class="tg-link__item"' + attrs + '>' +
      thumb +
      '<div class="tg-link__main">' +
        '<span class="tg-link__name">' + esc(l.title) + '</span>' +
        (l.desc ? '<span class="tg-link__desc">' + esc(l.desc) + '</span>' : '') +
      '</div>' +
      linkVoteHTML(l) +
      (jumpable ? '<span class="tg-link__ext">↗</span>' : '') +
      '</div>';
  }

  /** 渲染友情链接隐藏屏（独立前缀 .tg-link*，单列块级不并排）。 */
  function renderHome(root) {
    if (!on() || !root) return;
    root.innerHTML = '<div class="tg-link"><div class="tg-link__hint">正在加载友情链接…</div></div>';
    list().then(function (res) {
      if (!on() || !root) return;
      const hint = res.cached
        ? '<div class="tg-link__hint">' + esc(res.message || '缓存数据') + '</div>' : '';
      if (!res.rows.length) {
        root.innerHTML = '<div class="tg-link">' + hint + ui.empty({
          icon: 'i-link',
          title: '暂无友情链接',
          desc: res.message || '站点当前没有发布友情链接'
        }) + '</div>';
        return;
      }
      root.innerHTML = '<div class="tg-link">' + hint +
        '<div class="tg-link__grid">' + res.rows.map(linkCardHTML).join('') + '</div>' +
        '</div>';
      hydrateLinkVotes(root);
    });
  }

  ui.on('link-open', function (el) {
    if (!on()) return;
    openExternal(el && el.getAttribute('data-url'));
  });

  /**
   * VOTE R2：友链点赞。按钮自身带 data-action，ui.js 的 closest('[data-action]')
   * 天然只命中点赞按钮，不会冒泡触发父卡片的 link-open；pending 期连点直接忽略。
   */
  ui.on('link-vote', function (el) {
    if (!on()) return;
    const lid = String(el && el.getAttribute && el.getAttribute('data-lid') || '');
    if (!/^\d+$/.test(lid)) return;
    if (el.classList && el.classList.contains('is-pending')) return;
    const vx = TG.social && TG.social.voteX;
    if (!vx || typeof vx.tap !== 'function') return;
    Promise.resolve(vx.tap('link', lid)).catch(function () { /* 点击路径绝不抛错 */ });
  });

  // VOTE R2：投票真值 / 回滚事件驱动友链按钮刷新（只处理 link 命名空间）
  if (TG.bus && typeof TG.bus.on === 'function') {
    TG.bus.on('tg:voteX', function (payload) {
      if (!payload || payload.ns !== 'link') return;
      hydrateLinkVotes();
    });
  }

  // 注意：ui.on 按 action 名覆盖式注册（handlers.set），「feature」已在 profile.js 统一分发
  // （含 data-name=links + addon 门控）。此处刻意不重复注册，避免加载顺序变化覆盖掉其余入口。

  TG.links = {
    list: list,
    normalizeLink: normalizeLink,
    openExternal: openExternal,
    linkCardHTML: linkCardHTML,
    renderHome: renderHome,
    hydrateVotes: hydrateVotes,
    hydrateLinkVotes: hydrateLinkVotes,
    gated: gated,
    on: on
  };
})(window.TG = window.TG || {});
