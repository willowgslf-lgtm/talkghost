/**
 * guishi.js — 鬼市频道（拓展包 T04）。
 *
 * 数据源（实测 Q2，只读 JSON 版）：
 *   POST b2/v1/app/getInfomationCats      → [{name,id,icon,link,count}]  分类真 name
 *   POST b2/v1/app/getInfomationIndex     → {cats,list:{pages,paged,data}}（支持 cat,paged）
 *   POST b2/v1/app/getInfomationSingle    → 详情，content.content 为富文本
 * 分类 name=null 的 index.cats 只作降级兜底（icon + id），绝不留空白分类名。
 *
 * ⚠️ 售卖边界（硬约束红线）：
 *   条目里的 price / type(出售) / contact / status 一律**不进 normalizeItem 输出**，
 *   UI 不渲染、不提供发布（insertInfomation）/下单/购买/联系卖家入口。
 *   只展示标题、正文、图片、作者、分类、时间。
 *
 * 门控：关闭态所有方法返回空结果且不发请求；入口由 profile 宫格 + 隐藏路由提供。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;
  const N = TG.normalize || {
    safeText: function (v) { return String(v == null ? '' : v).replace(/<[^>]*>/g, ''); },
    numId: function (v) { const m = /(\d+)/.exec(String(v == null ? '' : v)); return m ? m[1] : ''; },
    rowsOf: function (p) { return Array.isArray(p) ? p : (p && Array.isArray(p.data) ? p.data : []); },
    safeUrl: function (v) { return /^https?:\/\//i.test(String(v || '')) ? String(v) : ''; }
  };

  const TTL = 5 * 60 * 1000;
  let currentCat = '';
  let currentPage = 1;
  let lastCats = [];
  let lastList = { ok: false, rows: [], pages: 1, paged: 1 };
  let detailOpen = false;

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function gated(fallback) {
    return !on() || !TG.api || typeof TG.api.call !== 'function'
      ? Promise.resolve(Object.assign({ ok: false, gated: true }, fallback))
      : null;
  }

  function readCache(key) {
    const box = TG.store.get(key, null);
    if (!box || typeof box !== 'object' || !Array.isArray(box.value)) return null;
    if (!box.at || Date.now() - box.at > TTL) return null;
    return box.value;
  }

  function writeCache(key, value) {
    TG.store.set(key, { at: Date.now(), value: value });
  }

  function pick(raw, keys) {
    for (let i = 0; i < keys.length; i += 1) {
      const v = raw && raw[keys[i]];
      if (v !== null && v !== undefined && v !== '') return v;
    }
    return '';
  }

  /**
   * 分类归一：name 缺失时用 icon / id 兜底，绝不空白。
   * @returns {{id:string,name:string,icon:string,link:string}}
   */
  function parseCat(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const id = N.numId(pick(r, ['id', 'term_id']));
    const icon = String(pick(r, ['icon', 'image', 'thumb']) || '');
    const name = N.safeText(pick(r, ['name', 'title', 'cat_name']));
    return {
      id: id,
      name: name || (icon ? '分类 ' + id : (id ? '分类 ' + id : '全部')),
      icon: N.safeUrl(icon),
      link: ''
    };
  }

  function parseCats(raw) {
    const rows = N.rowsOf(raw).map(parseCat);
    const seen = Object.create(null);
    return rows.filter(function (c) {
      if (!c.id || seen[c.id]) return false;
      seen[c.id] = 1;
      return true;
    });
  }

  /**
   * 鬼市条目录一：白名单字段构造新对象，从源头杜绝售卖字段外泄。
   * 显式不读取 price / type / contact / status / buy / order / pay。
   */
  function normalizeItem(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const authorRaw = r.author && typeof r.author === 'object' ? r.author : {};
    const catRaw = r.cat && typeof r.cat === 'object' ? r.cat : {};
    const imagesRaw = Array.isArray(r.images) ? r.images : [];
    const contentRaw = r.content && typeof r.content === 'object'
      ? (r.content.rendered || r.content.content || '')
      : (r.content || '');
    return {
      id: N.numId(pick(r, ['id', 'post_id', 'item_id'])),
      title: N.safeText(pick(r, ['title', 'name', 'post_title'])),
      content: N.safeText(contentRaw),
      images: imagesRaw.map(N.safeUrl).filter(Boolean).slice(0, 6),
      author: {
        id: N.numId(pick(authorRaw, ['id', 'user_id'])),
        name: N.safeText(pick(authorRaw, ['name', 'display_name'])),
        avatar: N.safeUrl(pick(authorRaw, ['avatar', 'avatar_webp'])),
        link: ''
      },
      cat: {
        id: N.numId(pick(catRaw, ['term_id', 'id'])),
        name: N.safeText(pick(catRaw, ['name', 'cat_name']))
      },
      date: N.safeText(pick(r, ['_date', 'date', 'time', 'created']))
    };
  }

  /** 分类：首选 app/getInfomationCats（name 有值），失败退回 index.cats 的 icon/id 兜底。 */
  function cats() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return TG.api.call('app/getInfomationCats', {}).then(function (env) {
      if (!env || !env.ok) throw new Error('cats');
      const rows = parseCats(env.data);
      if (!rows.length) throw new Error('cats-empty');
      lastCats = rows;
      writeCache('guishi_cats', rows);
      return { ok: true, rows: rows, cached: false };
    }).catch(function () {
      const rows = readCache('guishi_cats') || lastCats;
      return { ok: !!rows.length, rows: rows, cached: !!rows.length };
    });
  }

  /**
   * 首页 / 分类列表：一次拿 cats + list。
   * @param {string} [cat] term_id；空串表示全部
   */
  function index(cat, paged) {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    const key = String(cat == null ? '' : cat);
    const page = Number(paged) > 0 ? Math.floor(Number(paged)) : 1;
    const params = { paged: page };
    if (key) params.cat = key;
    return TG.api.call('app/getInfomationIndex', params).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('index');
      const payload = env.data;
      const list = payload.list && typeof payload.list === 'object' ? payload.list : payload;
      const rows = N.rowsOf(list).map(normalizeItem).filter(function (n) { return !!n.id; });
      const out = {
        ok: true,
        rows: rows,
        cats: parseCats(payload.cats),
        pages: Math.max(1, Number(pick(list, ['pages', 'page_count'])) || 1),
        paged: Number(pick(list, ['paged', 'page'])) || page,
        cached: false
      };
      lastList = out;
      writeCache(key ? 'guishi_list_' + key + '_' + page : 'guishi_index', rows);
      return out;
    }).catch(function () {
      const rows = readCache(key ? 'guishi_list_' + key + '_' + page : 'guishi_index') || [];
      return {
        ok: !!rows.length,
        rows: rows,
        cats: lastCats,
        pages: 1,
        paged: page,
        cached: !!rows.length
      };
    });
  }

  /** 详情：正文经 safeText 去标签；只返回白名单字段。 */
  function detail(id) {
    const blocked = gated({ row: null });
    if (blocked) return blocked;
    const itemId = String(id == null ? '' : id).trim();
    if (!/^\d+$/.test(itemId)) {
      return Promise.resolve({ ok: false, row: null, message: '内容编号无效' });
    }
    return TG.api.call('app/getInfomationSingle', { id: itemId }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('detail');
      const raw = env.data && env.data.data ? env.data.data : env.data;
      const row = normalizeItem(raw);
      if (!row.id) row.id = itemId;
      writeCache('guishi_detail_' + itemId, [row]);
      return { ok: true, row: row, cached: false };
    }).catch(function () {
      const rows = readCache('guishi_detail_' + itemId);
      return {
        ok: !!(rows && rows.length),
        row: rows && rows.length ? rows[0] : null,
        cached: !!(rows && rows.length),
        message: rows && rows.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取内容'
      };
    });
  }

  function catsHTML(active) {
    if (!lastCats.length) return '';
    return '<div class="tg-guishi__cats">' +
      '<button class="tg-guishi__cat' + (!active ? ' is-active' : '') +
        '" type="button" data-action="guishi-cat" data-cat="">全部</button>' +
      lastCats.map(function (c) {
        return '<button class="tg-guishi__cat' + (active === c.id ? ' is-active' : '') +
          '" type="button" data-action="guishi-cat" data-cat="' + esc(c.id) + '">' +
          esc(c.name) + '</button>';
      }).join('') + '</div>';
  }

  function rowsHTML(rows) {
    if (!rows.length) {
      return ui.empty({ icon: 'i-bookmark', title: '这里还没有内容', desc: '换个分类看看，或稍后再来' });
    }
    return rows.map(function (row) {
      return '<button class="tg-guishi__item" type="button" data-action="guishi-detail" data-id="' +
        esc(row.id) + '">' +
        '<div class="tg-guishi__title">' + esc(row.title || '未命名') + '</div>' +
        '<div class="tg-guishi__meta">' + esc(row.cat.name) +
          (row.author.name ? ' · ' + esc(row.author.name) : '') +
          (row.date ? ' · ' + esc(row.date) : '') + '</div>' +
        '</button>';
    }).join('');
  }

  function paintList(root) {
    if (!root) return;
    root.innerHTML = '<div class="tg-guishi">' + catsHTML(currentCat) +
      (lastList.cached ? '<div class="tg-guishi__meta">暂时无法同步，显示缓存内容</div>' : '') +
      rowsHTML(lastList.rows) +
      (currentPage < lastList.pages
        ? '<button class="tg-gold__more" type="button" data-action="guishi-more">加载更多</button>'
        : '') +
      '</div>';
  }

  function loadCatsAndList(root, cat, page) {
    Promise.all([cats(), index(cat, page)]).then(function (res) {
      if (!on() || !root) return;
      if (res[0] && res[0].rows.length) lastCats = res[0].rows;
      lastList = res[1] || lastList;
      paintList(root);
    });
  }

  function renderHome(root) {
    if (!on() || !root) return;
    currentCat = '';
    currentPage = 1;
    detailOpen = false;
    root.innerHTML = '<div class="tg-guishi"><div class="tg-guishi__meta">正在加载鬼市内容…</div></div>';
    loadCatsAndList(root, '', 1);
  }

  /** 详情：只渲染白名单字段（标题 / 正文 / 图片 / 作者 / 分类 / 时间）。 */
  function openDetail(id) {
    if (!on()) return Promise.resolve(null);
    const root = document.getElementById('screen-guishi');
    if (!root) return Promise.resolve(null);
    // 搜索结果 / 深链跳详情时确保该屏可见。
    if (TG.bus && typeof TG.bus.emit === 'function' && TG.state.get('tab') !== 'guishi') {
      TG.bus.emit('tg:tab', 'guishi');
    }
    detailOpen = true;
    root.innerHTML = '<div class="tg-guishi"><div class="tg-guishi__meta">正在加载内容…</div></div>';
    return detail(id).then(function (res) {
      if (!on() || !root || !detailOpen) return res;
      const row = res.row;
      if (!row) {
        root.innerHTML = '<div class="tg-guishi"><button class="tg-guishi__back" type="button" ' +
          'data-action="guishi-back">返回列表</button>' +
          ui.empty({ icon: 'i-bookmark', title: '暂时无法打开', desc: res.message || '请稍后重试' }) +
          '</div>';
        return res;
      }
      root.innerHTML = '<div class="tg-guishi tg-guishi__detail">' +
        '<button class="tg-guishi__back" type="button" data-action="guishi-back">返回列表</button>' +
        '<h1>' + esc(row.title || '未命名') + '</h1>' +
        '<div class="tg-guishi__meta">' + esc(row.cat.name) +
          (row.author.name ? ' · ' + esc(row.author.name) : '') +
          (row.date ? ' · ' + esc(row.date) : '') + '</div>' +
        '<div class="tg-guishi__content">' + esc(row.content || '这篇内容暂无正文') + '</div>' +
        row.images.map(function (url) {
          return '<img class="tg-guishi__img" src="' + esc(url) + '" alt="" loading="lazy" />';
        }).join('') +
        '</div>';
      return res;
    });
  }

  ui.on('guishi-cat', function (el) {
    if (!on()) return;
    currentCat = String(el.getAttribute('data-cat') || '');
    currentPage = 1;
    detailOpen = false;
    const root = document.getElementById('screen-guishi');
    if (root) loadCatsAndList(root, currentCat, 1);
  });

  ui.on('guishi-more', function () {
    if (!on() || detailOpen || currentPage >= lastList.pages) return;
    const next = currentPage + 1;
    const root = document.getElementById('screen-guishi');
    index(currentCat, next).then(function (res) {
      if (!res.ok || !res.rows.length || !on() || !root) return;
      lastList.rows = lastList.rows.concat(res.rows);
      lastList.pages = res.pages;
      currentPage = next;
      paintList(root);
    });
  });

  ui.on('guishi-detail', function (el) {
    if (!on()) return;
    openDetail(el.getAttribute('data-id'));
  });

  ui.on('guishi-back', function () {
    if (!on()) return;
    detailOpen = false;
    const root = document.getElementById('screen-guishi');
    paintList(root);
  });

  TG.guishi = {
    cats: cats,
    index: index,
    detail: detail,
    parseCats: parseCats,
    parseList: function (raw) { return N.rowsOf(raw).map(normalizeItem); },
    normalizeItem: normalizeItem,
    renderHome: renderHome,
    openDetail: openDetail
  };
})(window.TG = window.TG || {});
