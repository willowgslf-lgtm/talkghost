/**
 * notice.js — 站点公告 / 关于本站（拓展包 T02）。
 *
 * 数据源（实测 Q1）：
 *   b2/v1/app/getAnnouncements → {pages,list:[]}（JSON）
 *   b2/v1/getLatestAnnouncement → [{title,href,thumb,date,desc}]（空列表兜底）
 *   b2/v1/app/getAbout → {about:'160',privacy:'120',terms:'143',copyright:'...'}
 *   GET wp/v2/pages/<id> → {content:{rendered:HTML}} → TG.normalize.safeText
 *
 * 硬约束：
 *   1. 所有公开方法开头 TG.addon.on() 门控，关闭态不发任何请求。
 *   2. 富文本一律 safeText 去标签 + esc()/textContent 渲染，禁止 innerHTML 裸奔。
 *   3. about=160 实测 404 → 跳过该项，不白屏；无公告显示诚实空态。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;
  const N = TG.normalize || {
    safeText: function (v) {
      if (v && typeof v === 'object' && typeof v.rendered === 'string') {
        return String(v.rendered).replace(/<[^>]*>/g, '');
      }
      return String(v == null ? '' : v).replace(/<[^>]*>/g, '');
    },
    rowsOf: function (p) { return Array.isArray(p) ? p : (p && Array.isArray(p.list) ? p.list : []); }
  };

  const TTL = 5 * 60 * 1000;
  const PAGE_LABELS = {
    about: '关于本站',
    privacy: '平台隐私保护政策',
    terms: '平台许可及服务协议',
    copyright: '版权声明'
  };
  let notices = [];
  let cachedAbout = [];
  let loaded = false;

  function gated(fallback) {
    return !(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on()) ||
      !TG.api || typeof TG.api.call !== 'function'
      ? Promise.resolve(Object.assign({ ok: false, gated: true }, fallback))
      : null;
  }

  function normalizeNotice(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      title: N.safeText(r.title || r.name),
      href: String(r.href || r.link || r.url || ''),
      thumb: String(r.thumb || r.image || ''),
      date: N.safeText(r.date || r.created || r.time),
      desc: N.safeText(r.desc || r.description || r.excerpt || r.content)
    };
  }

  /** 公告列表：app 版为空时回源 getLatestAnnouncement（诚实空态兜底）。 */
  function announcements() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return TG.api.call('app/getAnnouncements', {}).then(function (env) {
      const payload = env && env.ok ? (env.data || {}) : {};
      let rows = N.rowsOf(payload).map(normalizeNotice).filter(function (n) { return !!n.title; });
      if (!rows.length) {
        return getLatest(payload).then(function (fallback) {
          const out = { ok: true, rows: fallback, cached: false, message: '' };
          notices = fallback;
          loaded = true;
          TG.store.set('notice_list', { at: Date.now(), value: fallback });
          return out;
        });
      }
      notices = rows;
      loaded = true;
      TG.store.set('notice_list', { at: Date.now(), value: rows });
      return { ok: true, rows: rows, cached: false, message: '' };
    }).catch(function () {
      const box = TG.store.get('notice_list', null);
      const rows = box && Array.isArray(box.value) ? box.value : notices;
      return {
        ok: !!rows.length,
        rows: rows,
        cached: !!rows.length,
        message: rows.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取站点公告'
      };
    });
  }

  /** 最新公告兜底：latest 返回数组或 {data:[]}。 */
  function getLatest(payload) {
    return TG.api.call('getLatestAnnouncement', {}).then(function (env) {
      if (env && env.ok && env.data) {
        const rows = N.rowsOf(env.data).map(normalizeNotice).filter(function (n) { return !!n.title; });
        if (rows.length) return rows;
      }
      // 站点当前账号确实无公告：连 html 片段里有标题也不臆造，返回空数组。
      const html = payload && payload.html ? String(payload.html) : '';
      const titles = payload && Array.isArray(payload.titles) ? payload.titles : [];
      if (!html && !titles.length) return [];
      return titles.map(function (t) {
        return normalizeNotice(typeof t === 'string' ? { title: t } : t);
      }).filter(function (n) { return !!n.title; });
    }).catch(function () {
      return [];
    });
  }

  function latest() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return TG.api.call('getLatestAnnouncement', {}).then(function (env) {
      const rows = (env && env.ok && env.data) ? N.rowsOf(env.data).map(normalizeNotice) : [];
      return { ok: !!rows.length, rows: rows, cached: false, message: '' };
    }).catch(function () {
      return { ok: false, rows: [], cached: false, message: '暂时无法获取公告' };
    });
  }

  /** 关于页：getAbout → 页面 ID → wp/v2/pages/<id> GET → safeText。 */
  function aboutPages() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return TG.api.call('app/getAbout', {}).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('about');
      const src = env.data;
      const ids = [];
      Object.keys(PAGE_LABELS).forEach(function (key) {
        const id = String(src[key] == null ? '' : src[key]).trim();
        if (/^\d+$/.test(id) && ids.indexOf(id) < 0) ids.push(id);
      });
      if (!ids.length) return [];
      const jobs = ids.map(function (id) {
        return TG.api.wp({ path: 'wp/v2/pages/' + id, method: 'GET' }).then(function (wp) {
          if (!wp || !wp.ok || !wp.data) return null;
          const body = N.safeText(wp.data.content || wp.data);
          if (!body) return null;
          const key = Object.keys(PAGE_LABELS).filter(function (k) {
            return String(src[k]) === id;
          })[0] || 'about';
          return { key: key, title: PAGE_LABELS[key] || '关于本站', id: id, body: body };
        }).catch(function () {
          // about=160 实测 404：跳过该项，其余页照常展示。
          return null;
        });
      });
      return Promise.all(jobs).then(function (rows) {
        return rows.filter(Boolean);
      });
    }).then(function (rows) {
      cachedAbout = rows;
      loaded = true;
      TG.store.set('about_pages', { at: Date.now(), value: rows });
      return { ok: !!rows.length, rows: rows, cached: false, message: '' };
    }).catch(function () {
      const box = TG.store.get('about_pages', null);
      const rows = box && box.at && Date.now() - box.at < TTL && Array.isArray(box.value)
        ? box.value : cachedAbout;
      return {
        ok: !!rows.length,
        rows: rows,
        cached: !!rows.length,
        message: rows.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取关于内容'
      };
    });
  }

  function noticesHTML(res) {
    if (!res.rows.length) {
      return ui.empty({
        icon: 'i-text',
        title: '暂无公告',
        desc: res.message || '站点当前没有发布公告'
      });
    }
    return (res.cached ? '<div class="tg-notice__hint">' + esc(res.message) + '</div>' : '') +
      res.rows.map(function (n) {
        const open = n.href
          ? '<a class="tg-notice__title" href="' + esc(n.href) +
            '" target="_blank" rel="noopener noreferrer">' + esc(n.title) + '</a>'
          : '<span class="tg-notice__title">' + esc(n.title) + '</span>';
        return '<div class="tg-notice__item">' + open +
          (n.date ? '<div class="tg-notice__date">' + esc(n.date) + '</div>' : '') +
          (n.desc ? '<div class="tg-notice__desc">' + esc(n.desc) + '</div>' : '') +
          '</div>';
      }).join('');
  }

  /** 渲染站点公告隐藏屏。 */
  function renderNotices(root) {
    if (!TG.addon || !TG.addon.on() || !root) return;
    // 2026-12-15 排版修复：容器改用 tg-noticelist，避开 ui.js 降级细条 .tg-notice
    // （后者是 flex 横排定高细条，会把多条公告挤成多列）。子元素 __item/__title/__desc 无冲突保留。
    root.innerHTML = '<div class="tg-noticelist"><div class="tg-notice__hint">正在加载站点公告…</div></div>';
    announcements().then(function (res) {
      if (!TG.addon.on() || !root) return;
      root.innerHTML = '<div class="tg-noticelist">' + noticesHTML(res) + '</div>';
    });
  }

  /** 填充「关于」sheet 里的站点正文容器（容器由 overlays.js 在门控开启时预留）。 */
  function renderAbout(container) {
    if (!TG.addon || !TG.addon.on()) return Promise.resolve(null);
    if (!container) return Promise.resolve(null);
    return aboutPages().then(function (res) {
      if (!TG.addon.on() || !container) return res;
      if (!res.rows.length) {
        container.innerHTML = '<div class="tg-about-site__title">关于本站</div>' +
          '<div class="tg-about-site">' + esc(res.message || '暂时无法获取站点关于内容') + '</div>';
        return res;
      }
      // 全部走 esc() 输出纯文本，站点 HTML 已在 safeText 阶段去标签。
      container.innerHTML = res.rows.map(function (p) {
        return '<div class="tg-about-site__title">' + esc(p.title) + '</div>' +
          '<div class="tg-about-site">' + esc(p.body.slice(0, 12000)) + '</div>';
      }).join('');
      return res;
    });
  }

  ui.on('notices', function () {
    if (!TG.addon || !TG.addon.on()) return;
    TG.bus.emit('tg:tab', 'notices');
  });

  ui.on('notice-refresh', function () {
    if (!TG.addon || !TG.addon.on()) return;
    const root = document.getElementById('screen-notices');
    renderNotices(root);
  });

  TG.notice = {
    announcements: announcements,
    latest: latest,
    aboutPages: aboutPages,
    safeText: function (v) { return N.safeText(v); },
    normalizeNotice: normalizeNotice,
    renderNotices: renderNotices,
    renderAbout: renderAbout
  };
})(window.TG = window.TG || {});
