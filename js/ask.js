/**
 * ask.js — 问答频道（FEATURES2 / R3，拓展包门控）。
 *
 * 数据源（架构师实测 Q3，均可匿名 POST）：
 *   POST b2/v1/getAskData {paged,count:15,type:'hot',author:0,cat:0,s:''}
 *     → {pages,paged,data:[{id,title,desc,author,metas{answer_count,views},last_answer}]}
 *     · 问题自带正文 desc → 问题详情无需独立接口，直接用列表项对象
 *   POST b2/v1/getAnswerData {parent_id:<问题id>,paged,count:15,type:'hot',fliter:'hot'}
 *     → {pages,paged,data:[{post_id,content(HTML),author,best,date_normal,views}]}
 *     · ★ 入参是 parent_id，不是 ask_id / topic_id（getTopicAnswerList 是圈子话题的，弃用）
 *     · 只有「问题→回答」一层，无楼中楼；提问/回答/采纳均为 P1，本轮不做
 *
 * 硬约束：关闭态零入口零请求；回答正文 HTML 片段走 safeText + textContent；
 * 独立类名 .tg-ask*；头像定尺寸 24px，回答上下排列不重叠；best 显示角标。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;
  const N = TG.normalize;

  const TTL = 5 * 60 * 1000;
  let cachedItems = [];

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function gated(fallback) {
    if (on() && TG.api && typeof TG.api.call === 'function') return null;
    return Promise.resolve(Object.assign({ ok: false, gated: true }, fallback || {}));
  }

  /** 真实 DOM 用 textContent 落文本；无 DOM 环境退回转义后的 innerHTML。 */
  function setText(node, text) {
    if (!node) return;
    const value = String(text == null ? '' : text);
    if ('textContent' in node) node.textContent = value;
    else node.innerHTML = esc(value);
  }

  function normalizeAuthor(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      id: N.numId(r.id),
      name: N.safeText(r.name),
      avatar: N.safeUrl(r.avatar || r.thumb || ''),
      link: N.safeUrl(r.link || r.url || '', { allowExternal: true })
    };
  }

  /**
   * 问题归一（desc 即问题正文）。
   * @returns {{id:string,title:string,desc:string,author:Object,answerCount:number,views:number,link:string,lastAnswer:Object}|null}
   */
  function normalizeAsk(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = N.numId(raw.id);
    if (!id) return null;
    const metas = raw.metas && typeof raw.metas === 'object' ? raw.metas : {};
    return {
      id: id,
      title: N.safeText(raw.title),
      desc: N.safeText(raw.desc || raw.content || raw.excerpt),
      author: normalizeAuthor(raw.author),
      answerCount: Math.max(0, Number(metas.answer_count) || 0),
      views: Math.max(0, Number(metas.views) || 0),
      link: N.safeUrl(raw.link),
      lastAnswer: normalizeAuthor(raw.last_answer || raw.lastAnswer)
    };
  }

  /**
   * 回答归一（content 是 HTML 片段 → safeText）。
   * @returns {{postId:string,content:string,author:Object,dateNormal:string,best:boolean,views:number}|null}
   */
  function normalizeAnswer(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const postId = N.numId(raw.post_id || raw.id);
    if (!postId) return null;
    const bestRaw = raw.best;
    return {
      postId: postId,
      content: N.safeText(raw.content),
      author: normalizeAuthor(raw.author),
      dateNormal: N.safeText(raw.date_normal || raw.date || raw.ctime),
      best: bestRaw === true || Number(bestRaw) === 1,
      views: Math.max(0, Number(raw.views) || 0)
    };
  }

  /**
   * 问答列表（匿名可读）。
   * @returns {Promise<Object>} {ok,data,pages,paged,cached,message,gated}
   */
  function list(paged) {
    const blocked = gated({ data: [], pages: 1, paged: 1 });
    if (blocked) return blocked;
    const page = Math.max(1, Number(paged) || 1);
    return TG.api.call('getAskData', {
      paged: page, count: 15, type: 'hot', author: 0, cat: 0, s: ''
    }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('getAskData');
      const payload = env.data;
      const rows = (Array.isArray(payload.data) ? payload.data : N.rowsOf(payload))
        .map(normalizeAsk).filter(Boolean);
      cachedItems = rows;
      const out = {
        ok: true,
        data: rows,
        pages: Math.max(1, Number(payload.pages) || 1),
        paged: page,
        cached: false,
        message: '',
        gated: false
      };
      TG.store.set('ask_list_' + page, { at: Date.now(), value: rows });
      return out;
    }).catch(function () {
      const box = TG.store.get('ask_list_' + page, null);
      const cached = box && Array.isArray(box.value) ? box.value : [];
      return {
        ok: cached.length > 0,
        data: cached.map(normalizeAsk).filter(Boolean),
        pages: 1,
        paged: page,
        cached: cached.length > 0,
        message: cached.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取问答列表',
        gated: false
      };
    });
  }

  /**
   * 某问题的回答列表。★ parent_id = 问题 id。
   * @param {string|number} parentId
   * @returns {Promise<Object>} {ok,data,pages,cached,message,gated}
   */
  function answers(parentId, paged) {
    const blocked = gated({ data: [], pages: 1 });
    if (blocked) return blocked;
    const id = N.numId(parentId);
    if (!id) {
      return Promise.resolve({ ok: false, data: [], pages: 1, cached: false,
        message: '问题编号无效', gated: false });
    }
    const page = Math.max(1, Number(paged) || 1);
    return TG.api.call('getAnswerData', {
      parent_id: id,
      paged: page,
      count: 15,
      type: 'hot',
      fliter: 'hot'
    }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('getAnswerData');
      const payload = env.data;
      const rows = (Array.isArray(payload.data) ? payload.data : N.rowsOf(payload))
        .map(normalizeAnswer).filter(Boolean);
      const out = {
        ok: true,
        data: rows,
        pages: Math.max(1, Number(payload.pages) || 1),
        cached: false,
        message: '',
        gated: false
      };
      TG.store.set('ask_answers_' + id + '_' + page, { at: Date.now(), value: rows });
      return out;
    }).catch(function () {
      const box = TG.store.get('ask_answers_' + id + '_' + page, null);
      const cached = box && Array.isArray(box.value) ? box.value : [];
      // 缓存里已是 normalizeAnswer 产出的行（主键 postId），不能再走一次归一：
      // normalizeAnswer 只读 raw.post_id/raw.id，会把已归一行全部过滤成空数组。
      // 与 taskcenter / links 的降级读缓存保持一致，成功路径不动。
      return {
        ok: cached.length > 0,
        data: cached.slice(),
        pages: 1,
        cached: cached.length > 0,
        message: cached.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取回答',
        gated: false
      };
    });
  }

  /** 24px 固定头像：有效 URL 用 img，否则首字母兜底，尺寸恒定不错位。 */
  function avatarHTML(author) {
    const a = author || {};
    const name = a.name || '';
    if (a.avatar) {
      return '<img class="tg-ask__avatar" src="' + esc(a.avatar) + '" alt="' + esc(name) +
        '" loading="lazy">';
    }
    return '<span class="tg-ask__avatar is-text">' + esc(U.firstChar(name) || '?') + '</span>';
  }

  function askListHTML(rows) {
    if (!rows || !rows.length) {
      return ui.empty({ icon: 'i-chat', title: '暂无问答', desc: '站点当前没有发布问题' });
    }
    return '<div class="tg-ask__list">' + rows.map(function (a) {
      const meta = a.answerCount + ' 回答 · ' + a.views + ' 浏览' +
        (a.lastAnswer && a.lastAnswer.name ? ' · 最新 ' + a.lastAnswer.name : '');
      return '<button class="tg-ask__item" type="button" data-action="ask-open" data-id="' +
        esc(a.id) + '">' +
        '<span class="tg-ask__title">' + esc(a.title || '未命名问题') + '</span>' +
        '<span class="tg-ask__author">' + avatarHTML(a.author) +
          '<span class="tg-ask__meta">' + esc((a.author && a.author.name) || '') +
            ' · ' + esc(meta) + '</span>' +
        '</span>' +
        '</button>';
    }).join('') + '</div>';
  }

  /** 渲染问答频道首页（块级问题卡片）。 */
  function renderHome(root) {
    if (!on() || !root) return;
    root.innerHTML = '<div class="tg-ask"><div class="tg-ask__hint">正在加载问答…</div></div>';
    list(1).then(function (res) {
      if (!on() || !root) return;
      const hint = res.cached
        ? '<div class="tg-ask__hint">' + esc(res.message || '缓存数据') + '</div>' : '';
      root.innerHTML = '<div class="tg-ask">' + hint + askListHTML(res.data) + '</div>';
    });
  }

  /**
   * 渲染问题详情二级页。问题正文取列表项 desc（无独立详情接口）。
   * @param {Element} root
   * @param {Object|string|number} askItem 列表项对象或问题 id
   */
  function renderDetail(root, askItem) {
    if (!on() || !root) return;
    let item = askItem && typeof askItem === 'object' ? askItem : null;
    if (!item) {
      const id = N.numId(askItem);
      item = cachedItems.filter(function (x) { return x.id === id; })[0] || null;
    }
    if (!item) {
      root.innerHTML = '<div class="tg-ask">' + ui.empty({
        icon: 'i-chat', title: '问题暂不可用', desc: '请返回列表后重试'
      }) + '</div>';
      return;
    }
    // 防御性 safeText：即便调用方传入未归一对象，站点 HTML 也不会以字面标签显示。
    const body = N.safeText(item.desc) || '该问题没有正文';
    const title = N.safeText(item.title);
    root.innerHTML = '<div class="tg-ask"><div class="tg-ask__detail">' +
      '<button class="tg-ask__back" type="button" data-action="ask-back">‹ 返回问答列表</button>' +
      '<div class="tg-ask__detailtitle">' + esc(title) + '</div>' +
      '<div class="tg-ask__author">' + avatarHTML(item.author) +
        '<span class="tg-ask__meta">' + esc((item.author && item.author.name) || '') +
          ' · ' + esc(item.answerCount + ' 回答 · ' + item.views + ' 浏览') + '</span>' +
      '</div>' +
      '<div class="tg-ask__qtext">' + esc(body) + '</div>' +
      '<div class="tg-ask__answers"><div class="tg-ask__hint">正在加载回答…</div></div>' +
      '</div></div>';
    setText(root.querySelector('.tg-ask__qtext'), body);
    answers(item.id, 1).then(function (res) {
      if (!on() || !root) return;
      const box = root.querySelector('.tg-ask__answers');
      if (!box) return;
      if (!res.data.length) {
        setText(box, '');
        const emptyEl = document.createElement ? document.createElement('div') : null;
        if (emptyEl) {
          emptyEl.className = 'tg-ask__hint';
          emptyEl.textContent = res.message || '暂无回答';
          box.appendChild(emptyEl);
        }
        return;
      }
      const html = res.data.map(function (ans) {
        const authorName = (ans.author && ans.author.name) || '匿名用户';
        return '<div class="tg-ask__answer">' +
          '<div class="tg-ask__answerhead">' + avatarHTML(ans.author) +
            '<span class="tg-ask__answermeta">' + esc(authorName) +
              (ans.dateNormal ? ' · ' + esc(ans.dateNormal) : '') +
            '</span>' +
            (ans.best ? '<span class="tg-ask__best">最佳答案</span>' : '') +
          '</div>' +
          '<div class="tg-ask__answerbody">' + esc(ans.content) + '</div>' +
          '</div>';
      }).join('');
      if ('innerHTML' in box) box.innerHTML = html;
      const bodies = box.querySelectorAll ? box.querySelectorAll('.tg-ask__answerbody') : [];
      for (let i = 0; i < bodies.length && i < res.data.length; i += 1) {
        setText(bodies[i], res.data[i].content);
      }
    });
  }

  ui.on('ask-open', function (el) {
    if (!on()) return;
    const id = String((el && el.getAttribute('data-id')) || '');
    const item = cachedItems.filter(function (x) { return x.id === id; })[0] || null;
    renderDetail(document.getElementById('screen-ask'), item || id);
  });

  ui.on('ask-back', function () {
    if (!on()) return;
    renderHome(document.getElementById('screen-ask'));
  });

  TG.ask = {
    list: list,
    answers: answers,
    normalizeAsk: normalizeAsk,
    normalizeAnswer: normalizeAnswer,
    askListHTML: askListHTML,
    renderHome: renderHome,
    renderDetail: renderDetail,
    gated: gated,
    on: on
  };
})(window.TG = window.TG || {});
