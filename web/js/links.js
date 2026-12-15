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
  const ui = TG.ui;
  const N = TG.normalize;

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

  /**
   * 单条友链归一。
   * @param {Object} raw wp/v2/links 数组项
   * @returns {{id:string,title:string,desc:string,iconUrl:string,detailUrl:string}|null}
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
    return {
      id: N.numId(raw.id),
      title: title,
      desc: N.safeText(raw.content || raw.excerpt),
      iconUrl: N.safeUrl(rawIcon),
      // link 是站内详情页；safeUrl 默认白名单放行 talkghost.com，拒 javascript:/空。
      detailUrl: N.safeUrl(raw.link || (raw.title && raw.title.rendered ? raw.link : ''))
    };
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
      lastMeta = { ok: true, cached: false, message: '', gated: false };
      TG.store.set('links_list', { at: Date.now(), value: rows });
      return { ok: true, rows: rows, cached: false, message: '', gated: false };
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
    });
  }

  ui.on('link-open', function (el) {
    if (!on()) return;
    openExternal(el && el.getAttribute('data-url'));
  });

  // 注意：ui.on 按 action 名覆盖式注册（handlers.set），「feature」已在 profile.js 统一分发
  // （含 data-name=links + addon 门控）。此处刻意不重复注册，避免加载顺序变化覆盖掉其余入口。

  TG.links = {
    list: list,
    normalizeLink: normalizeLink,
    openExternal: openExternal,
    linkCardHTML: linkCardHTML,
    renderHome: renderHome,
    gated: gated,
    on: on
  };
})(window.TG = window.TG || {});
