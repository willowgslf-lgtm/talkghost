/**
 * gold.js — 积分明细 / 积分榜（拓展包 T02）。
 *
 * 数据源（干净 JSON，实测见 FEATURES1-DESIGN Q1）：
 *   getUserGoldData → {credit,money}   （money 一律不展示、不触碰）
 *   getGoldList     → {pages,data,unread}
 *   getGoldTop      → TopRow[]
 *
 * 硬约束：
 *   1. 所有公开方法开头 TG.addon.on() 门控：关闭态返回空结果且**不发请求**。
 *   2. 不引入任务中心 / 领取动作；不展示 money / 支付语义。
 *   3. 失败读短 TTL 缓存并标注「缓存数据」，无缓存给诚实空态，绝不白屏。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;
  const N = TG.normalize || {
    safeText: function (v) { return String(v == null ? '' : v); },
    numId: function (v) { const m = /(\d+)/.exec(String(v == null ? '' : v)); return m ? m[1] : ''; },
    rowsOf: function (p) { return Array.isArray(p) ? p : (p && Array.isArray(p.data) ? p.data : []); }
  };

  const TTL = 60 * 1000;
  let currentTab = 'list';
  let currentPage = 1;
  let lastList = { ok: false, rows: [], pages: 1, cached: false, message: '' };
  let lastTop = { ok: false, rows: [], cached: false, message: '' };
  let lastCredit = null;

  /** 门控：关闭态统一空信封，不触碰 TG.api。 */
  function gated(fallback) {
    return !(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on()) ||
      !TG.api || typeof TG.api.call !== 'function'
      ? Promise.resolve(Object.assign({ ok: false, gated: true, message: '' }, fallback))
      : null;
  }

  function readCache(key) {
    const box = TG.store.get(key, null);
    if (!box || typeof box !== 'object' || !Array.isArray(box.value)) return null;
    const at = Number(box.at) || 0;
    if (!at || Date.now() - at > TTL) return null;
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
   * 积分流水归一。只保留展示字段，绝不带 money / 支付语义。
   * @param {*} raw
   * @returns {{id:string,date:string,typeText:string,msg:string,to:string,total:string}}
   */
  function normalizeRow(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      id: String(pick(r, ['id', 'pk', '_id', 'log_id'])),
      date: N.safeText(pick(r, ['date', 'time', 'created', 'created_at', '_date'])),
      typeText: N.safeText(pick(r, ['type_text', 'typeText', 'action', 'name', 'type'])),
      msg: N.safeText(pick(r, ['msg', 'message', 'description', 'content', 'detail', 'title'])),
      to: N.safeText(pick(r, ['to', 'target', 'user_name', 'user'])),
      total: N.safeText(pick(r, ['total', 'credit', 'balance', 'gold', 'points']))
    };
  }

  /** 积分榜归一：名次由数组顺序给出；credit 缺失时诚实空串，不用 0 冒充。 */
  function normalizeTop(raw, index) {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      id: N.numId(pick(r, ['id', 'user_id', 'author_id', 'link'])),
      name: N.safeText(pick(r, ['name', 'user_name', 'display_name'])),
      avatar: N.safeText(pick(r, ['avatar', 'avatar_webp', 'avatar_url'])),
      credit: N.safeText(pick(r, ['credit', 'gold', 'points', 'score'])),
      rank: Number(index) + 1
    };
  }

  /** 我的积分总额（只取 credit；money 读都不读）。 */
  function credit() {
    const blocked = gated({ credit: null, moneyIgnored: true });
    if (blocked) return blocked;
    return TG.api.call('getUserGoldData', {}).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('credit');
      const raw = Number(env.data.credit);
      if (!isFinite(raw)) throw new Error('credit-missing');
      const value = String(env.data.credit);
      lastCredit = value;
      TG.store.set('gold_credit', { at: Date.now(), value: value });
      return { ok: true, credit: value, cached: false, message: '' };
    }).catch(function () {
      const cached = TG.store.get('gold_credit', null);
      const value = cached && typeof cached.value === 'string' ? cached.value : lastCredit;
      return {
        ok: !!value,
        credit: value || null,
        cached: !!value,
        message: value ? '暂时无法同步，显示缓存数据' : '暂时无法获取积分'
      };
    });
  }

  /** 积分明细；pages>1 时由 render 里的「加载更多」触发 paged+1。 */
  function list(paged) {
    const blocked = gated({ rows: [], pages: 1 });
    if (blocked) return blocked;
    const page = Number(paged) > 0 ? Math.floor(Number(paged)) : 1;
    return TG.api.call('getGoldList', { paged: page }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('list');
      const payload = env.data;
      const rows = N.rowsOf(payload).map(normalizeRow);
      const pages = Math.max(1, Number(pick(payload, ['pages', 'page_count'])) || 1);
      const out = { ok: true, rows: rows, pages: pages, cached: false, message: '' };
      lastList = out;
      writeCache('gold_list_' + page, rows);
      return out;
    }).catch(function () {
      const cached = readCache('gold_list_' + page);
      const rows = cached || (page === 1 ? lastList.rows : []);
      return {
        ok: !!rows.length,
        rows: rows,
        pages: lastList.pages,
        cached: !!rows.length,
        message: rows.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取积分明细'
      };
    });
  }

  /** 积分榜（只读，不涉及领取）。 */
  function top() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return TG.api.call('getGoldTop', {}).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('top');
      const rows = N.rowsOf(env.data).map(normalizeTop);
      const out = { ok: true, rows: rows, cached: false, message: '' };
      lastTop = out;
      writeCache('gold_top', rows);
      return out;
    }).catch(function () {
      const rows = readCache('gold_top') || lastTop.rows;
      return {
        ok: !!rows.length,
        rows: rows,
        cached: !!rows.length,
        message: rows.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取积分榜'
      };
    });
  }

  function listHTML(res) {
    if (!res.rows.length) {
      return ui.empty({
        icon: 'i-text',
        title: '暂无积分明细',
        desc: res.message || '站点暂时没有返回流水'
      });
    }
    return (res.cached ? '<div class="tg-gold__hint">' + esc(res.message) + '</div>' : '') +
      '<div class="tg-gold__rows">' + res.rows.map(function (row) {
        return '<div class="tg-gold__row">' +
          '<div class="tg-gold__row-main">' +
            '<div class="tg-gold__row-msg">' + esc(row.msg || row.typeText || '积分变动') + '</div>' +
            '<div class="tg-gold__row-sub">' + esc(row.date) +
              (row.typeText && row.typeText !== row.msg ? ' · ' + esc(row.typeText) : '') +
              (row.to ? ' · ' + esc(row.to) : '') + '</div>' +
          '</div>' +
          (row.total ? '<span class="tg-gold__delta">' + esc(row.total) + '</span>' : '') +
          '</div>';
      }).join('') + '</div>' +
      (currentPage < res.pages
        ? '<button class="tg-gold__more" type="button" data-action="gold-more">加载更多</button>'
        : '');
  }

  function topHTML(res) {
    if (!res.rows.length) {
      return ui.empty({
        icon: 'i-user',
        title: '暂无积分榜',
        desc: res.message || '站点暂时没有返回榜单'
      });
    }
    return (res.cached ? '<div class="tg-gold__hint">' + esc(res.message) + '</div>' : '') +
      '<div class="tg-gold__rows">' + res.rows.map(function (row) {
        return '<div class="tg-gold__row">' +
          '<span class="tg-gold__rank">' + (row.rank < 10 ? '0' : '') + row.rank + '</span>' +
          ui.avatar(row.name || '灵', row.avatar, 'tg-avatar--32') +
          '<div class="tg-gold__row-main">' +
            '<div class="tg-gold__row-msg">' + esc(row.name || '匿名') + '</div>' +
            '<div class="tg-gold__row-sub">第 ' + row.rank + ' 名</div>' +
          '</div>' +
          (row.credit ? '<span class="tg-gold__delta">' + esc(row.credit) + '</span>' : '') +
          '</div>';
      }).join('') + '</div>';
  }

  function paint(root) {
    if (!root) return;
    const tabs = '<div class="tg-gold__tabs">' +
      '<button class="tg-gold__tab' + (currentTab === 'list' ? ' is-active' : '') +
        '" type="button" data-action="gold-tab" data-tab="list">积分明细</button>' +
      '<button class="tg-gold__tab' + (currentTab === 'top' ? ' is-active' : '') +
        '" type="button" data-action="gold-tab" data-tab="top">积分榜</button>' +
      '</div>';
    const total = lastCredit === null
      ? ''
      : '<div class="tg-gold__total"><span>我的积分</span><b>' + esc(lastCredit) + '</b></div>';
    const body = currentTab === 'top' ? topHTML(lastTop) : listHTML(lastList);
    root.innerHTML = '<div class="tg-gold">' + tabs + total + body + '</div>';
  }

  /** 供 views.js 委托挂载；关闭态由 app.js 路由回落，不会走到这里。 */
  function renderHome(root) {
    if (!TG.addon || !TG.addon.on()) return;
    if (!root) return;
    currentTab = 'list';
    currentPage = 1;
    paint(root);
    Promise.all([credit(), list(1), top()]).then(function () {
      paint(root);
    });
  }

  function update(root) {
    if (!TG.addon || !TG.addon.on()) return;
    currentPage = 1;
    Promise.all([credit(), list(1), top()]).then(function () {
      paint(root);
    });
  }

  ui.on('gold-tab', function (el) {
    currentTab = el.getAttribute('data-tab') === 'top' ? 'top' : 'list';
    const root = document.getElementById('screen-gold');
    if (!TG.addon.on()) return;
    paint(root);
    if (currentTab === 'top' && !lastTop.rows.length) {
      top().then(function () { paint(root); });
    }
  });

  ui.on('gold-more', function () {
    if (!TG.addon || !TG.addon.on()) return;
    if (currentPage >= lastList.pages) return;
    const nextPage = currentPage + 1;
    const root = document.getElementById('screen-gold');
    list(nextPage).then(function (res) {
      if (!res.ok || !res.rows.length) return;
      lastList.rows = lastList.rows.concat(res.rows);
      lastList.pages = res.pages;
      currentPage = nextPage;
      paint(root);
    });
  });

  TG.gold = {
    credit: credit,
    list: list,
    top: top,
    normalizeRow: normalizeRow,
    normalizeTop: normalizeTop,
    renderHome: renderHome,
    renderGold: renderHome,
    renderTop: function (root) {
      if (!TG.addon || !TG.addon.on() || !root) return;
      currentTab = 'top';
      paint(root);
      if (!lastTop.rows.length) top().then(function () { paint(root); });
    },
    update: update
  };
})(window.TG = window.TG || {});
