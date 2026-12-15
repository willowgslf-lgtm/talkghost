/**
 * document.js — 文档中心（FEATURES2 / R2，拓展包门控）。
 *
 * 数据源（架构师实测 Q2，均可匿名 POST）：
 *   POST b2/v1/app/documentIndex {paged:1, term:1} → {term:[], posts:[], pages}
 *     · term 传任意值即带出分类；按类筛选传 term_id（不是 cat / cid）
 *   POST b2/v1/app/documentSingle {post_id:<id>} → {data:{title,content:{content:HTML},...}}
 *     · ★ 入参是 post_id，不是 id（实测用 id 返回空）
 *     · 正文是 HTML 片段 → TG.normalize.safeText → textContent + white-space:pre-wrap
 *     · download.error / link:false → 不展示下载与购买（规避售卖红线）
 *
 * 硬约束：关闭态零入口零请求；独立类名 .tg-doc*；分类 flex-wrap 不挤多列；
 * 正文长段落/长英文/长链接正确折行；禁止 innerHTML 裸奔站点内容。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;
  const N = TG.normalize;

  const TTL = 5 * 60 * 1000;
  let activeTerm = '';
  let cachedCats = [];
  let cachedPosts = [];

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function gated(fallback) {
    if (on() && TG.api && typeof TG.api.call === 'function') return null;
    return Promise.resolve(Object.assign({ ok: false, gated: true }, fallback || {}));
  }

  /** 真实 DOM 用 textContent 落文本；无 DOM 环境（Node 单测）退回转义后的 innerHTML。 */
  function setText(node, text) {
    if (!node) return;
    const value = String(text == null ? '' : text);
    if ('textContent' in node) node.textContent = value;
    else node.innerHTML = esc(value);
  }

  function normalizeCat(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = N.numId(raw.id !== undefined ? raw.id : raw.term_id);
    const name = N.safeText(raw.name);
    if (!id || !name) return null;
    return { id: id, name: name, img: String(raw.img || raw.icon || '') };
  }

  /**
   * 文档列表项归一。
   * @returns {{id:string,title:string,date:string,desc:string,link:string,catName:string}|null}
   */
  function normalizePost(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = N.numId(raw.id !== undefined ? raw.id : raw.post_id);
    if (!id) return null;
    return {
      id: id,
      title: N.safeText(raw.title),
      date: N.safeText(raw.date || raw._date),
      desc: N.safeText(raw.desc || raw.excerpt || raw.content),
      link: N.safeUrl(raw.link),
      catName: N.safeText(raw.cat && raw.cat.name)
    };
  }

  /**
   * 文档首页 / 分类筛选。
   * @param {number} paged 页码
   * @param {string|number} [termId] 传入则按 term_id 筛选，否则 {paged,term:1} 取分类+列表
   * @returns {Promise<Object>} {ok,cats,posts,pages,cached,message,gated}
   */
  function index(paged, termId) {
    const blocked = gated({ cats: [], posts: [], pages: 1 });
    if (blocked) return blocked;
    const page = Math.max(1, Number(paged) || 1);
    const params = { paged: page };
    if (termId) params.term_id = termId;
    else params.term = 1;
    return TG.api.call('app/documentIndex', params).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('documentIndex');
      const payload = env.data;
      const cats = (Array.isArray(payload.term) ? payload.term : [])
        .map(normalizeCat).filter(Boolean);
      const posts = (Array.isArray(payload.posts) ? payload.posts : N.rowsOf(payload))
        .map(normalizePost).filter(Boolean);
      if (cats.length) cachedCats = cats;
      cachedPosts = posts;
      const out = {
        ok: true,
        cats: cats.length ? cats : cachedCats,
        posts: posts,
        pages: Math.max(1, Number(payload.pages) || 1),
        cached: false,
        message: '',
        gated: false
      };
      TG.store.set('doc_index', {
        at: Date.now(),
        value: { cats: out.cats, posts: posts, pages: out.pages }
      });
      return out;
    }).catch(function () {
      const box = TG.store.get('doc_index', null);
      const cached = box && Array.isArray(box.value && box.value.posts) ? box.value : null;
      return {
        ok: !!cached,
        cats: cachedCats,
        posts: cached ? cached.posts.map(normalizePost).filter(Boolean) : cachedPosts,
        pages: cached ? cached.pages : 1,
        cached: !!cached,
        message: cached ? '暂时无法同步，显示缓存数据' : '暂时无法获取文档列表',
        gated: false
      };
    });
  }

  /** 分类列表（复用首页 {term:1} 结果，接口形态不变）。 */
  function cats() {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    return index(1).then(function (res) {
      return { ok: res.ok, rows: res.cats, cached: res.cached, message: res.message, gated: false };
    });
  }

  /**
   * 文档详情。★ 必须用 post_id（用 id 会返回空正文）。
   * @param {string|number} postId
   * @returns {Promise<Object>} {ok,title,content,date,catName,cached,message,gated}
   */
  function detail(postId) {
    const blocked = gated({ title: '', content: '' });
    if (blocked) return blocked;
    const id = N.numId(postId);
    if (!id) {
      return Promise.resolve({ ok: false, title: '', content: '', date: '', catName: '',
        cached: false, message: '文档编号无效', gated: false });
    }
    return TG.api.call('app/documentSingle', { post_id: id }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('documentSingle');
      const root = env.data;
      const d = root && root.data && typeof root.data === 'object' ? root.data : (root || {});
      const rawContent = d.content && typeof d.content === 'object'
        ? (d.content.content || d.content.rendered || d.content.text || '') : (d.content || '');
      const out = {
        ok: true,
        title: N.safeText(d.title),
        content: N.safeText(rawContent),
        date: N.safeText(d.date || d._date),
        // 站点实测 term 在响应根层（与 data 平级）；兼容回 data.term 以防代理层包装差异。
        catName: N.safeText((root && root.term && root.term.name) || (d.term && d.term.name)),
        cached: false,
        message: '',
        gated: false
      };
      TG.store.set('doc_detail_' + id, { at: Date.now(), value: out });
      return out;
    }).catch(function () {
      const box = TG.store.get('doc_detail_' + id, null);
      const cached = box && box.value && typeof box.value === 'object' ? box.value : null;
      if (cached) {
        return Object.assign({}, cached, { cached: true, gated: false,
          message: '暂时无法同步，显示缓存数据' });
      }
      return { ok: false, title: '', content: '', date: '', catName: '',
        cached: false, message: '暂时无法获取文档正文', gated: false };
    });
  }

  /** 分类条：横向 flex-wrap，绝不设 column-count / 多列。 */
  function catBarHTML(catList, active) {
    const current = String(active == null ? '' : active);
    const all = '<button class="tg-doc__cat' + (current ? '' : ' is-active') +
      '" type="button" data-action="doc-cat" data-id="">全部</button>';
    return '<div class="tg-doc__cats">' + all + (catList || []).map(function (c) {
      const onCls = String(c.id) === current ? ' is-active' : '';
      return '<button class="tg-doc__cat' + onCls + '" type="button" data-action="doc-cat" data-id="' +
        esc(c.id) + '">' + esc(c.name) + '</button>';
    }).join('') + '</div>';
  }

  /** 文档列表：块级兄弟节点逐条上下排列。 */
  function docListHTML(posts) {
    if (!posts || !posts.length) {
      return ui.empty({ icon: 'i-text', title: '暂无文档', desc: '该分类下站点当前没有文档' });
    }
    return '<div class="tg-doc__list">' + posts.map(function (p) {
      return '<button class="tg-doc__item" type="button" data-action="doc-open" data-id="' +
        esc(p.id) + '">' +
        '<span class="tg-doc__title">' + esc(p.title || ('文档 ' + p.id)) + '</span>' +
        (p.desc ? '<span class="tg-doc__desc">' + esc(p.desc) + '</span>' : '') +
        ((p.catName || p.date) ? '<span class="tg-doc__meta">' +
          esc([p.catName, p.date].filter(Boolean).join(' · ')) + '</span>' : '') +
        '</button>';
    }).join('') + '</div>';
  }

  /** 渲染文档中心首页（分类 + 列表）。 */
  function renderHome(root) {
    if (!on() || !root) return;
    root.innerHTML = '<div class="tg-doc"><div class="tg-doc__hint">正在加载文档…</div></div>';
    index(1, activeTerm).then(function (res) {
      if (!on() || !root) return;
      const hint = res.cached
        ? '<div class="tg-doc__hint">' + esc(res.message || '缓存数据') + '</div>' : '';
      root.innerHTML = '<div class="tg-doc">' + hint +
        catBarHTML(res.cats, activeTerm) + docListHTML(res.posts) + '</div>';
    });
  }

  /** 渲染文档详情二级页；正文先 esc() 落壳，再用 textContent 覆盖，杜绝裸 HTML 注入。 */
  function renderDetail(root, postId) {
    if (!on() || !root) return;
    const id = N.numId(postId);
    root.innerHTML = '<div class="tg-doc"><div class="tg-doc__detail">' +
      '<button class="tg-doc__back" type="button" data-action="doc-back">‹ 返回文档列表</button>' +
      '<div class="tg-doc__detailtitle"></div>' +
      '<div class="tg-doc__meta"></div>' +
      '<div class="tg-doc__body">正在加载文档正文…</div>' +
      '</div></div>';
    detail(id).then(function (doc) {
      if (!on() || !root) return;
      setText(root.querySelector('.tg-doc__detailtitle'), doc.title || '文档正文');
      setText(root.querySelector('.tg-doc__meta'), [doc.catName, doc.date].filter(Boolean).join(' · '));
      setText(root.querySelector('.tg-doc__body'), doc.content || doc.message || '暂无正文');
    });
  }

  ui.on('doc-cat', function (el) {
    if (!on()) return;
    activeTerm = String((el && el.getAttribute('data-id')) || '');
    renderHome(document.getElementById('screen-doc'));
  });

  ui.on('doc-open', function (el) {
    if (!on()) return;
    const root = document.getElementById('screen-doc');
    renderDetail(root, el && el.getAttribute('data-id'));
  });

  ui.on('doc-back', function () {
    if (!on()) return;
    renderHome(document.getElementById('screen-doc'));
  });

  TG.document = {
    index: index,
    cats: cats,
    detail: detail,
    normalizePost: normalizePost,
    normalizeCat: normalizeCat,
    catBarHTML: catBarHTML,
    docListHTML: docListHTML,
    renderHome: renderHome,
    renderDetail: renderDetail,
    gated: gated,
    on: on
  };
})(window.TG = window.TG || {});
