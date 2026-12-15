/**
 * search.js — 站点多类型搜索升级（拓展包 T05）。
 *
 * 实测结论（Q3）：
 *   GET wp/v2/search 一次覆盖 post / circle / infomation
 *   GET wp/v2/users  补 user 类
 *   POST search→404 / users→400；tjsearch / searchUsers 全 403；circleSearch 不按词过滤 → 全弃用。
 *
 * 去重：post:<id> / circle:<id> / infomation:<id> / user:<id>，聚合 key = subtype:id。
 * 跳转：post→阅读器、circle→openTopic、infomation→鬼市详情、user→作者主页。
 * 关闭态：本模块所有方法直接返回空，overlays.js 走回 TG.data.search 本地过滤。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;
  const N = TG.normalize || {
    safeText: function (v) { return String(v == null ? '' : v).replace(/<[^>]*>/g, ''); },
    numId: function (v) { const m = /(\d+)/.exec(String(v == null ? '' : v)); return m ? m[1] : ''; },
    safeUrl: function (v) { return /^https?:\/\//i.test(String(v || '')) ? String(v) : ''; }
  };

  const GROUPS = [
    { subtype: 'post', label: '文章' },
    { subtype: 'circle', label: '圈子' },
    { subtype: 'infomation', label: '鬼市' },
    { subtype: 'user', label: '用户' }
  ];
  let lastHits = [];

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function emptyEnv(reason) {
    return Promise.resolve({
      ok: false,
      gated: true,
      data: { posts: [], users: [], errors: [] },
      reason: reason || 'addon'
    });
  }

  /**
   * 站点搜索：两接口并行（由 api.search 内部发 GET）。
   * @param {string} kw
   * @param {number} [page]
   */
  function search(kw, page) {
    const key = String(kw == null ? '' : kw).trim();
    if (!on() || !TG.api || typeof TG.api.search !== 'function') return emptyEnv();
    if (!key) return emptyEnv('param');
    return TG.api.search(key, page).then(function (env) {
      if (!env) return { ok: false, data: { posts: [], users: [], errors: [] } };
      const data = env.data || {};
      const hits = [];
      (Array.isArray(data.posts) ? data.posts : []).forEach(function (raw) {
        const hit = normalizeHit(raw, 'site');
        if (hit) hits.push(hit);
      });
      (Array.isArray(data.users) ? data.users : []).forEach(function (raw) {
        const hit = normalizeHit(raw, 'user');
        if (hit) hits.push(hit);
      });
      const unique = dedupe(hits);
      lastHits = unique;
      return {
        ok: env.ok,
        data: {
          hits: unique,
          errors: Array.isArray(data.errors) ? data.errors : [],
          partial: !env.ok && unique.length > 0
        }
      };
    }).catch(function () {
      return { ok: false, data: { hits: [], errors: ['搜索服务暂不可用'], partial: false } };
    });
  }

  /** 内容搜索 / 用户搜索（单独暴露，便于契约测试与离线兜底）。 */
  function searchSite(kw, page) {
    if (!on()) return emptyEnv();
    return search(kw, page).then(function (env) {
      const hits = ((env.data && env.data.hits) || []).filter(function (h) { return h.subtype !== 'user'; });
      return { ok: env.ok, hits: hits };
    });
  }

  function searchUsers(kw) {
    if (!on()) return emptyEnv();
    return search(kw, 1).then(function (env) {
      const hits = ((env.data && env.data.hits) || []).filter(function (h) { return h.subtype === 'user'; });
      return { ok: env.ok, hits: hits };
    });
  }

  /**
   * 单条归一。wp/v2/search 的 subtype 可能是 post/circle/infomation；
   * 用户接口固定 user。未知 subtype 收敛为 post，绝不引入商品 / 订单类型。
   */
  function normalizeHit(raw, kind) {
    if (!raw || typeof raw !== 'object') return null;
    if (kind === 'user') {
      const id = N.numId(raw.id);
      if (!id) return null;
      return {
        key: 'user:' + id,
        subtype: 'user',
        id: id,
        title: N.safeText(raw.name || raw.slug),
        url: String(raw.link || raw.url || ''),
        image: String((raw.avatar_urls && (raw.avatar_urls['96'] || raw.avatar_urls['48'])) || ''),
        desc: N.safeText(raw.description)
      };
    }
    const id = N.numId(raw.id);
    if (!id) return null;
    let subtype = String(raw.subtype || raw.type || 'post').toLowerCase();
    if (subtype !== 'circle' && subtype !== 'infomation') subtype = 'post';
    return {
      key: subtype + ':' + id,
      subtype: subtype,
      id: id,
      title: N.safeText(raw.title),
      url: String(raw.url || ''),
      image: '',
      desc: ''
    };
  }

  /** 按 subtype:id 去重，保留首次出现顺序。 */
  function dedupe(hits) {
    const seen = Object.create(null);
    return (Array.isArray(hits) ? hits : []).filter(function (hit) {
      if (!hit || !hit.key || seen[hit.key]) return false;
      seen[hit.key] = 1;
      return true;
    });
  }

  function hitHTML(hit, kw) {
    const meta = GROUPS.filter(function (g) { return g.subtype === hit.subtype; })[0];
    return '<button class="tg-searchhit" type="button" data-action="search-hit" ' +
      'data-subtype="' + esc(hit.subtype) + '" data-id="' + esc(hit.id) + '">' +
      (hit.image ? '<img class="tg-searchhit__thumb" src="' + esc(N.safeUrl(hit.image)) +
        '" alt="" loading="lazy" />' : '') +
      '<span class="tg-searchhit__main">' +
        '<span class="tg-searchhit__title">' + U.mark(hit.title || '未命名', kw) + '</span>' +
        '<span class="tg-searchhit__meta">' + esc(meta ? meta.label : '内容') +
          (hit.desc ? ' · ' + esc(hit.desc.slice(0, 40)) : '') + '</span>' +
      '</span>' +
      iconArrow() + '</button>';
  }

  function iconArrow() {
    return U.icon('i-chevron');
  }

  /**
   * 渲染分组结果到搜索层 body。全部字符串经 esc()/mark() 转义，站点 HTML 不裸奔。
   * @param {Element} container
   * @param {string} kw
   * @param {Object} env api.search 结果（data.hits）
   */
  function renderResults(container, kw, env) {
    if (!on() || !container) return;
    const data = env && env.data ? env.data : {};
    const hits = Array.isArray(data.hits) ? data.hits : [];
    if (!hits.length) {
      const msg = data.errors && data.errors.length ? data.errors[0] : '未找到相关内容';
      container.innerHTML = '<div class="tg-search__count">找到 0 条 · 关键词「' + esc(kw) + '」</div>' +
        ui.empty({
          icon: 'i-search',
          title: msg,
          desc: '换个词，或去书库按分类看',
          action: { label: '打开书库', action: 'to-library' }
        });
      return;
    }
    let html = '<div class="tg-search__count">找到 ' + hits.length + ' 条 · 关键词「' + esc(kw) + '」</div>';
    if (data.partial) {
      html += '<div class="tg-searchhit__empty">部分结果来自本地缓存，联网搜索暂时不可用</div>';
    }
    GROUPS.forEach(function (group) {
      const rows = hits.filter(function (h) { return h.subtype === group.subtype; });
      if (!rows.length) return;
      html += '<div class="tg-searchhit__grouphead">' + group.label + ' · ' + rows.length + '</div>' +
        rows.map(function (hit) { return hitHTML(hit, kw); }).join('');
    });
    container.innerHTML = html;
  }

  /** 结果跳转：四类各归其位，鬼市结果直达详情；不引入商品 / 订单类型。 */
  function jump(hit) {
    if (!on() || !hit || !hit.id) return;
    if (hit.subtype === 'post') {
      if (TG.reader && typeof TG.reader.open === 'function') TG.reader.open(hit.id);
      else TG.toast('打开文章失败，请稍后重试', 'warn');
      return;
    }
    if (hit.subtype === 'circle') {
      if (TG.circle && typeof TG.circle.openTopic === 'function') TG.circle.openTopic(hit.id);
      else TG.toast('打开圈子内容失败，请稍后重试', 'warn');
      return;
    }
    if (hit.subtype === 'infomation') {
      if (TG.guishi && typeof TG.guishi.openDetail === 'function') TG.guishi.openDetail(hit.id);
      else TG.toast('打开鬼市内容失败，请稍后重试', 'warn');
      return;
    }
    if (hit.subtype === 'user') {
      // source:'site' 不触发圈子的双源核验，避免按昵称猜账号（防串号）。
      if (TG.overlays && TG.overlays.author && typeof TG.overlays.author.open === 'function') {
        TG.overlays.author.open(String(hit.id), {
          name: hit.title, siteId: Number(hit.id), source: 'site'
        });
      } else TG.toast('打开作者主页失败，请稍后重试', 'warn');
    }
  }

  ui.on('search-hit', function (el) {
    if (!on()) return;
    const hit = lastHits.filter(function (h) {
      return h.subtype === el.getAttribute('data-subtype') && h.id === el.getAttribute('data-id');
    })[0];
    if (hit) jump(hit);
  });

  TG.search = {
    search: search,
    searchSite: searchSite,
    searchUsers: searchUsers,
    normalizeHit: normalizeHit,
    dedupe: dedupe,
    renderResults: renderResults,
    jump: jump
  };
})(window.TG = window.TG || {});
