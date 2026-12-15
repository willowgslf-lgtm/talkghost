/**
 * sitefav.js — 站点收藏打通（拓展包 T03）。
 *
 * 站点接口：POST b2/v1/app/getUserFavorites {paged} → {data:[],pages,count}（JSON 版）
 * 弃用老接口 b2/v1/getUserFavoritesList（data 是 HTML 片段）。
 *
 * 修复 views.js:412 空壳缺陷：site_saved 升级为完整条目对象数组
 *   [{id,title,image,link,excerpt,added}]，兼容旧 id 数组；缺字段时才回退 byId。
 * 本地 bookmarks 与站点 site_saved **严格分离**，本模块从不写 bookmarks。
 *
 * 门控：关闭态 sync() 不发请求、不写 site_saved，views.js 保持 3.3.9 原空壳。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;
  const N = TG.normalize || {
    safeText: function (v) { return String(v == null ? '' : v); },
    numId: function (v) { const m = /(\d+)/.exec(String(v == null ? '' : v)); return m ? m[1] : ''; },
    rowsOf: function (p) { return Array.isArray(p) ? p : (p && Array.isArray(p.data) ? p.data : []); }
  };

  const TTL = 5 * 60 * 1000;
  let lastSyncAt = 0;
  let busy = false;

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function pick(raw, keys) {
    for (let i = 0; i < keys.length; i += 1) {
      const v = raw && raw[keys[i]];
      if (v !== null && v !== undefined && v !== '') return v;
    }
    return '';
  }

  /**
   * 站点收藏项归一。多候选键容错（真实有数据时若字段不同，只改这里）。
   * @returns {{id:string,title:string,image:string,link:string,excerpt:string,added:string}|null}
   */
  function normalizeFav(raw) {
    if (!raw) return null;
    if (typeof raw === 'string' || typeof raw === 'number') {
      const id = N.numId(raw);
      return id ? { id: id, title: '', image: '', link: '', excerpt: '', added: '' } : null;
    }
    if (typeof raw !== 'object') return null;
    const id = N.numId(pick(raw, ['id', 'post_id', 'object_id', 'pk', 'link', 'url']));
    if (!id) return null;
    const rawImage = pick(raw, ['image', 'thumb', 'cover', 'img', 'thumbnail']);
    return {
      id: id,
      title: N.safeText(pick(raw, ['title', 'name', 'post_title'])),
      image: String(rawImage || ''),
      link: String(pick(raw, ['link', 'url', 'href']) || ''),
      excerpt: N.safeText(pick(raw, ['excerpt', 'description', 'desc', 'content', 'summary'])),
      added: N.safeText(pick(raw, ['added', 'date', 'created', 'time']))
    };
  }

  /** 兼容旧 id 数组 / 新对象数组；任何脏数据都不让列表白屏。 */
  function normalizeCached(value) {
    const list = Array.isArray(value) ? value : [];
    return list.map(normalizeFav).filter(Boolean);
  }

  /**
   * 回源站点收藏。关闭态 / 未登录 / 节流窗口内直接短路，**绝不发请求**。
   * @param {{force?:boolean}} [opts]
   * @returns {Promise<{ok:boolean,rows:Array,pages:number,count:number,cached:boolean,message:string}>}
   */
  function sync(opts) {
    const o = opts || {};
    if (!on() || !TG.api || typeof TG.api.call !== 'function') {
      return Promise.resolve({ ok: false, rows: [], pages: 1, count: 0, cached: false, message: '', gated: true });
    }
    const session = TG.state.get('session') || {};
    if (!session.ok) {
      return Promise.resolve({ ok: false, rows: [], pages: 1, count: 0,
        cached: false, message: '请先登录', reason: 'auth' });
    }
    if (busy) {
      return Promise.resolve({ ok: false, rows: normalizeCached(TG.store.get('site_saved', [])),
        pages: 1, count: 0, cached: true, message: '' });
    }
    if (!o.force && lastSyncAt && Date.now() - lastSyncAt < TTL) {
      const rows = normalizeCached(TG.store.get('site_saved', []));
      return Promise.resolve({ ok: !!rows.length, rows: rows, pages: 1, count: rows.length,
        cached: true, message: '' });
    }
    busy = true;
    return TG.api.call('app/getUserFavorites', { paged: 1 }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('favorites');
      const payload = env.data;
      const rows = N.rowsOf(payload).map(normalizeFav).filter(Boolean);
      const at = new Date().toISOString();
      TG.store.set('site_saved', rows);
      TG.store.set('site_saved_at', at);
      lastSyncAt = Date.now();
      busy = false;
      return { ok: true, rows: rows, pages: Number(payload.pages) || 1,
        count: Number(payload.count) || rows.length, cached: false, message: '' };
    }).catch(function () {
      busy = false;
      const rows = normalizeCached(TG.store.get('site_saved', []));
      return {
        ok: !!rows.length,
        rows: rows,
        pages: 1,
        count: rows.length,
        cached: !!rows.length,
        message: rows.length ? '暂时无法同步，显示缓存数据' : '暂时无法同步，请稍后重试'
      };
    });
  }

  /** 完整对象渲染：优先用条目自身元数据，缺字段才回退本地 byId。 */
  function itemsHTML(rows) {
    return rows.map(function (item) {
      const local = TG.data && typeof TG.data.byId === 'function' ? TG.data.byId(item.id) : null;
      const view = {
        id: item.id,
        title: item.title || (local && local.title) || ('文章 ' + item.id),
        image: item.image || (local && local.image) || '',
        excerpt: item.excerpt || (local && local.excerpt) || '',
        date: item.added || (local && local.date) || ''
      };
      return ui.row.c(view);
    }).join('');
  }

  ui.on('site-saved-sync', function () {
    if (!on()) return;
    TG.sitefav.sync({ force: true }).then(function (res) {
      if (!on()) return;
      TG.views.update('saved');
      TG.toast(res.ok
        ? (res.rows.length ? '已同步 ' + res.rows.length + ' 条站点收藏' : '站点收藏为空')
        : (res.message || '暂时无法同步，请稍后重试'), res.ok ? '' : 'warn');
    });
  });

  TG.sitefav = {
    sync: sync,
    normalizeFav: normalizeFav,
    normalizeCached: normalizeCached,
    itemsHTML: itemsHTML,
    /** 只读缓存（关闭态 views.js 不走这条路径）。 */
    cached: function () {
      return on() ? normalizeCached(TG.store.get('site_saved', [])) : [];
    }
  };
})(window.TG = window.TG || {});
