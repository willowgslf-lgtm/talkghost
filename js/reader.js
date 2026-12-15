/**
 * reader.js — 阅读页（覆盖层 20）。
 *
 * 职责：正文渲染、顶部 2px 进度、字号、收藏、作者卡、相关故事、
 *       文末互动条挂载点、段落高亮 API（供播放器调用）。
 * 不负责：点赞/评论请求（T05）、语音播放（T04）——只保留接线点。
 *
 * v2 排版重做：
 *   - 段落自动分类：章节标题（--ch）/ 题记引句（--epi）/ 对话（--talk）/
 *     引文（--quote），首段真·首字下沉（--lead）
 *   - 文末层次：骑缝线收束 + 「完」落款 → 社交互动 → 作者卡 → 相关故事
 *   - 打开/关闭过渡：进入 translateY(12px)+fade，退出淡出（reduced-motion 归零）
 *   - 背景三态：默认 / 清晰（is-clear，纯色抬升面板）/ 照片（照片+主题化遮罩叠层）
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  let currentId = null;
  let scrollEl = null;
  let progEl = null;
  let textEl = null;
  let speakingIdx = -1;
  let writeTimer = 0;
  let closeTimer = 0;
  /** 已上屏的照片 dataURL 缓存：上屏走同步值避免闪白，真实值由 loadPhoto() 异步补。 */
  let photoCache = '';

  /* ==========================================================================
   * 段落分类
   * ========================================================================== */

  // 结构化章节标题：「第X章/回/节/卷」「一、」「1. 」（数字点后不得紧跟数字，避免误判 3.5 之类）
  const CHAPTER_RE = /^(?:第[一二三四五六七八九十百千两0-9]+[章回节卷]|[一二三四五六七八九十]+、|\d+[.、](?!\d)\s*\S{0,14}$)/;
  // 排除在题记判定之外的行首符号（@ 提及、括号注、话题符等）
  const EPI_STOP_RE = /^[@#（(【]/;

  /**
   * 判定段落的排版类别。
   * @param {string} body 已 trim 的段落文本
   * @param {number} index 段落在原文中的序号
   * @param {boolean} seenLong 之前是否已出现正文长段（题记只出现在文首区域）
   * @returns {string} 类别类名（空串表示普通正文段）
   */
  function paraClass(body, index, seenLong) {
    if (CHAPTER_RE.test(body)) return 'tg-reader__p--ch';
    // 整段被“”包裹且足够长 → 引文（题记/摘引）
    if (body.charAt(0) === '“' && body.charAt(body.length - 1) === '”' && body.length >= 16) {
      return 'tg-reader__p--quote';
    }
    // 以引号/直角引号起头的段落 → 对话
    if (body.charAt(0) === '“' || body.charAt(0) === '”' || body.charAt(0) === '「') {
      return 'tg-reader__p--talk';
    }
    // 文首区域的短行（无句末标点、不含冒号）→ 首行是章题，其余为题记
    if (!seenLong && body.length <= 16 && !/[。！？，、；：]$/.test(body) &&
        body.indexOf('：') === -1 && !EPI_STOP_RE.test(body)) {
      return index === 0 && body.length <= 8 ? 'tg-reader__p--ch' : 'tg-reader__p--epi';
    }
    return '';
  }

  function paragraphsHTML(paragraphs) {
    const list = Array.isArray(paragraphs) ? paragraphs : [];
    let seenLong = false;
    let leadAssigned = false;
    return list.map(function (text, index) {
      const body = String(text == null ? '' : text).trim();
      if (!body) return '';
      const cls = paraClass(body, index, seenLong);
      if (!cls) seenLong = true;
      // 第一段普通正文挂首字下沉（章题/题记/对话/引文不挂）
      const full = cls || (leadAssigned ? '' : 'tg-reader__p--lead');
      if (!cls) leadAssigned = true;
      return '<p class="tg-reader__p ' + full + '" data-para="' + index + '">' + esc(body) + '</p>';
    }).join('');
  }

  function fallbackHTML(url) {
    return '<div class="tg-reader__fallback">' +
      '<div class="tg-reader__fallbacktitle">这篇故事的正文需要去网页端阅读</div>' +
      '<a class="tg-btn tg-btn--primary" href="' + esc(url || 'https://www.talkghost.com') + '" target="_blank" rel="noopener noreferrer">在浏览器打开</a>' +
      '</div>';
  }

  function socialHTML(article) {
    const saved = TG.data.isSaved(article.id);
    const comments = U.num(article.comments);
    const commentText = comments !== null && comments > 0 ? String(comments) : '';
    return '<div class="tg-social" data-ref="social" data-id="' + esc(article.id) + '">' +
      '<button class="tg-social__btn" type="button" data-action="like" data-id="' + esc(article.id) + '" aria-label="点赞">' +
        icon('i-like') + '<span data-ref="likeLabel">赞</span>' +
      '</button>' +
      '<button class="tg-social__btn" type="button" data-action="open-comments" data-id="' + esc(article.id) + '" aria-label="评论">' +
        icon('i-chat') + '<span>评论' + (commentText ? ' ' + commentText : '') + '</span>' +
      '</button>' +
      '<button class="tg-social__btn' + (saved ? ' is-active' : '') + '" type="button" data-action="bookmark" data-id="' + esc(article.id) + '" aria-label="收藏">' +
        icon('i-bookmark') + '<span>' + (saved ? '已收藏' : '收藏') + '</span>' +
      '</button>' +
      '</div>';
  }

  /**
   * 点赞态同步：本地缓存先上屏，再拉站点真值覆盖（§6.2）。
   * @param {Object} article
   */
  function hydrateSocial(article) {
    if (!TG.social || !TG.social.vote) return;
    const id = String(article.id);
    applyVote(TG.social.vote.peek(id));
    TG.social.vote.get(id, true).then(applyVote);
  }

  /** @param {{up:number|null, isset_up:boolean}|null} entry */
  function applyVote(entry) {
    const el = ui.layer('reader');
    if (!el) return;
    const btn = el.querySelector('.tg-social [data-action="like"]');
    if (!btn) return;
    const label = btn.querySelector('[data-ref="likeLabel"]');
    const up = entry ? U.num(entry.up) : null;
    const isset = !!(entry && entry.isset_up);
    btn.classList.toggle('is-active', isset);
    btn.setAttribute('aria-pressed', isset ? 'true' : 'false');
    if (label) label.textContent = up !== null && up > 0 ? String(up) : '赞';
  }

  /** T04：拓展包关闭 / 非数字 id 时逐字保持 3.3.9 作者卡（只有作者名 + 查看作者）。 */
  function followEnabledFor(article) {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on()) &&
      !!TG.follow && /^\d+$/.test(String((article && article.author_id) || ''));
  }

  function authorCardHTML(article) {
    if (!article.author_id && !article.author) return '';
    const go = '<button class="tg-authorcard__go" type="button" data-action="open-author" data-key="' +
      esc(article.author_id || '') + '">' + '查看作者' + icon('i-chevron') + '</button>';
    const head = '<div class="tg-authorcard">' +
      ui.avatar(article.author || '灵', article.author_avatar, 'tg-avatar--44') +
      '<div class="tg-authorcard__main">' +
        '<div class="tg-authorcard__name">' + esc(article.author || '佚名') + '</div>' +
        '<div class="tg-authorcard__sub">' + esc(article.author_id || '') + '</div>' +
      '</div>';
    if (!followEnabledFor(article)) return head + go + '</div>';
    // 开启态：只加一个状态按钮，不碰正文渲染与原有「查看作者」入口。
    return head + '<div class="tg-authorcard__actions">' + go +
      TG.follow.buttonHTML(article.author_id) + '</div></div>';
  }

  /** 关注按钮状态回查（仅开启态 + 数字 id），失败静默保留「关注」默认态。 */
  function maybeLoadFollowState(article) {
    if (!followEnabledFor(article) || !TG.follow || typeof TG.follow.patchFromAuthor !== 'function') return;
    TG.follow.patchFromAuthor(article.author_id);
  }

  function relatedHTML(article) {
    const items = TG.data.related(article.id, 3);
    if (!items.length) return '';
    return '<section class="tg-sec tg-sec--related">' +
      '<div class="tg-sec__head"><h2 class="tg-sec__title">相关故事</h2>' +
      '<span class="tg-sec__count">' + items.length + ' 篇</span></div>' +
      '<div class="tg-list">' + items.map(function (item) {
        return ui.row.c(item);
      }).join('') + '</div>' +
      '</section>';
  }

  function metaHTML(article) {
    return '<div class="tg-reader__meta">' +
      '<button class="tg-reader__author" type="button" data-action="open-author" data-key="' + esc(article.author_id || '') + '">' +
        esc(article.author || '佚名') + '</button>' +
      '<span class="tg-reader__dot">·</span>' +
      '<span>' + esc(U.fmtDate(article.date)) + '</span>' +
      (U.num(article.readMinutes) ? '<span class="tg-reader__dot">·</span><span>' + U.num(article.readMinutes) + ' 分钟</span>' : '') +
      '</div>';
  }

  function render(article) {
    const el = ui.layer('reader');
    if (!el) return;
    const saved = TG.data.isSaved(article.id);
    el.innerHTML = '<div class="tg-reader">' +
      '<div class="tg-reader__prog"><i data-ref="prog"></i></div>' +
      '<div class="tg-reader__bar">' +
        '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="reader">' + icon('i-back') + '</button>' +
        '<div class="tg-reader__bartitle" title="' + esc(article.title) + '">' + esc(article.title) + '</div>' +
        '<div class="tg-reader__actions">' +
          '<button class="tg-iconbtn" type="button" aria-label="阅读偏好" data-action="sheet" data-id="prefs">' +
            '<span class="tg-reader__zi">字</span></button>' +
          '<button class="tg-iconbtn" type="button" aria-label="收听" data-action="read-listen">' + icon('i-volume') + '</button>' +
          '<button class="tg-iconbtn' + (saved ? ' is-saved' : '') + '" type="button" aria-label="收藏" data-action="bookmark" data-id="' + esc(article.id) + '">' +
            icon('i-bookmark') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="tg-reader__scroll" data-ref="scroll">' +
        '<article class="tg-reader__body">' +
          '<h1 class="tg-reader__h1">' + esc(article.title) + '</h1>' +
          metaHTML(article) +
          '<div class="tg-reader__hr"></div>' +
          '<div class="tg-reader__text" data-ref="text">' + paragraphsHTML(article.paragraphs) + '</div>' +
          '<div class="tg-reader__hr tg-reader__hr--end"></div>' +
          '<div class="tg-reader__end"><span>完</span></div>' +
          socialHTML(article) +
          authorCardHTML(article) +
          relatedHTML(article) +
        '</article>' +
      '</div>' +
      '<div class="tg-reader__sticky">' +
        '<button class="tg-reader__font" type="button" data-action="font-dec" aria-label="减小字号">A−</button>' +
        '<button class="tg-reader__font" type="button" data-action="font-inc" aria-label="增大字号">A+</button>' +
        '<button class="tg-btn tg-btn--primary tg-reader__listen" type="button" data-action="read-listen">' +
          icon('i-play') + '<span>收听</span></button>' +
      '</div>' +
      '</div>';

    scrollEl = el.querySelector('[data-ref="scroll"]');
    progEl = el.querySelector('[data-ref="prog"]');
    textEl = el.querySelector('[data-ref="text"]');
    applyBg();
    // 上次已读到的照片先同步上屏（不闪白），再异步校准真实值
    loadPhoto();
    bindScroll();
    hydrateSocial(article);
    maybeLoadFollowState(article);
  }

  /* ==========================================================================
   * 背景（默认 / 清晰 / 自定义照片）
   * ========================================================================== */

  /**
   * 阅读背景三态：
   *   default —— 页面底色，雾气氛围
   *   clear  —— is-clear 类，滚动区与正文区换纯色抬升面板，清晰高对比
   *   photo  —— 照片写入 --photo-url，由 CSS 叠主题化暗色遮罩，正文区半透明保证可读
   *
   * 照片源用 photoCache 同步值（IndexedDB 读取是异步的，不能在上屏链路里等），
   * 真实值由 loadPhoto() 异步刷新后再次调用本函数。
   */
  function applyBg() {
    const el = ui.layer('reader');
    if (!el || !scrollEl) return;
    const prefs = TG.state.get('prefs');
    const photo = photoCache;
    if (prefs.bg === 'photo' && photo) {
      scrollEl.style.setProperty('--photo-url', 'url("' + photo + '")');
      scrollEl.classList.add('has-photo');
    } else {
      scrollEl.style.removeProperty('--photo-url');
      scrollEl.classList.remove('has-photo');
    }
    el.classList.toggle('is-clear', prefs.bg === 'clear');
  }

  /**
   * 异步读取照片并重刷背景（IndexedDB 主存，localStorage 兜底）。
   * 失败时按「没有照片」处理，绝不抛未捕获异常。
   */
  function loadPhoto() {
    if (!TG.media || typeof TG.media.getPhoto !== 'function') {
      applyBg();
      return;
    }
    TG.media.getPhoto().then(function (url) {
      photoCache = url || '';
      applyBg();
    }).catch(function () {
      photoCache = '';
      applyBg();
    });
  }

  /* ==========================================================================
   * 进度
   * ========================================================================== */

  function writeProgress() {
    if (!currentId || !scrollEl) return;
    const max = scrollEl.scrollHeight - scrollEl.clientHeight;
    const ratio = max > 0 ? scrollEl.scrollTop / max : 0;
    TG.data.setProgress(currentId, ratio);
  }

  function onScroll() {
    if (!scrollEl) return;
    const max = scrollEl.scrollHeight - scrollEl.clientHeight;
    const ratio = max > 0 ? U.clamp(scrollEl.scrollTop / max, 0, 1) : 0;
    if (progEl) progEl.style.width = (ratio * 100).toFixed(2) + '%';
    if (TG.state.get('reader').id === currentId) {
      TG.state.set({ reader: { id: currentId, scrollTop: scrollEl.scrollTop } });
    }
    clearTimeout(writeTimer);
    writeTimer = setTimeout(writeProgress, 500);
  }

  function bindScroll() {
    if (!scrollEl) return;
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
  }

  function restoreProgress() {
    if (!scrollEl || !currentId) return;
    const p = TG.data.progress(currentId);
    if (p === null || p <= 0) return;
    U.raf(function () {
      const max = scrollEl.scrollHeight - scrollEl.clientHeight;
      if (max > 0) scrollEl.scrollTop = p * max;
      onScroll();
    });
  }

  /* ==========================================================================
   * 正文补全（本地无 paragraphs 时的降级链）
   * ========================================================================== */

  /**
   * 远端正文接口的作者/封面字段回填到本地文章对象。
   * 本地索引（含增量同步 posts）常缺 B2 自定义头像，文章详情页才是权威来源。
   */
  function mergeArticleMeta(article, remote) {
    if (!article || !remote) return false;
    const fields = ['title', 'date', 'author', 'author_id', 'author_avatar', 'author_url', 'author_bio', 'image', 'comments'];
    let changed = false;
    fields.forEach(function (key) {
      const val = remote[key];
      if (val === undefined || val === null || val === '') return;
      if (!article[key]) {
        article[key] = val;
        changed = true;
      }
    });
    // 正文配图可当作封面兜底，避免相关故事/列表只剩首字占位
    if (!article.image && Array.isArray(remote.images) && remote.images.length) {
      article.image = String(remote.images[0]);
      changed = true;
    }
    return changed;
  }

  /** 仅替换作者卡与相关故事两块 DOM，不重绘正文，避免滚动位置/高亮被重置。 */
  function refreshMetaSections(article) {
    const el = ui.layer('reader');
    if (!el) return;
    const oldCard = el.querySelector('.tg-authorcard');
    const cardHTML = authorCardHTML(article);
    if (oldCard && cardHTML) {
      const box = document.createElement('div');
      box.innerHTML = cardHTML;
      if (box.firstElementChild) oldCard.parentNode.replaceChild(box.firstElementChild, oldCard);
    } else if (!oldCard && cardHTML) {
      const anchor = el.querySelector('.tg-sec--related');
      if (anchor) anchor.insertAdjacentHTML('beforebegin', cardHTML);
    }
    maybeLoadFollowState(article);
    const oldRelated = el.querySelector('.tg-sec--related');
    const nextRelated = relatedHTML(article);
    if (oldRelated) {
      oldRelated.outerHTML = nextRelated;
    } else if (nextRelated) {
      el.querySelector('.tg-reader__body').insertAdjacentHTML('beforeend', nextRelated);
    }
  }

  /** 本地已有正文但缺作者头像时，单独补一次元数据（不覆盖正文）。 */
  function hydrateMetaOnly(article) {
    if (!TG.api || typeof TG.api.article !== 'function') return;
    const id = article.id;
    TG.api.article(id).then(function (env) {
      if (String(id) !== String(currentId) || !env || !env.ok || !env.data) return;
      if (mergeArticleMeta(article, env.data)) refreshMetaSections(article);
    });
  }

  function hydrateBody(article) {
    if (!textEl) return;
    textEl.innerHTML = '<div class="tg-reader__loading">正在加载正文…</div>';
    const id = article.id;
    TG.api.article(id).then(function (env) {
      if (String(id) !== String(currentId) || !textEl) return;
      const data = env.ok && env.data ? env.data : null;
      if (data && Array.isArray(data.paragraphs) && data.paragraphs.length) {
        article.paragraphs = data.paragraphs;
        article.images = data.images || article.images;
        textEl.innerHTML = paragraphsHTML(data.paragraphs);
      } else {
        textEl.innerHTML = fallbackHTML(article.url);
      }
      // 头像/封面/作者名以详情页为准：第 3 步只更新正文导致作者区一直是占位符
      if (data && mergeArticleMeta(article, data)) refreshMetaSections(article);
      restoreProgress();
    });
  }

  /* ==========================================================================
   * 过渡（打开 / 关闭）
   * ========================================================================== */

  /** 退出动画时长（reduced-motion 下直接归零，不滞留）。 */
  function closeDuration() {
    const reduce = typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return reduce ? 0 : 240;
  }

  /**
   * 给阅读层挂退出动画类：is-open 被移除后由 is-closing 顶住 display，
   * 动画播完再摘类真正隐藏。
   * @param {HTMLElement} el 阅读层元素
   */
  function beginCloseAnim(el) {
    if (!el || el.classList.contains('is-closing')) return;
    clearTimeout(closeTimer);
    el.classList.add('is-closing');
    closeTimer = setTimeout(function () {
      if (el) el.classList.remove('is-closing');
    }, closeDuration());
  }

  /* ==========================================================================
   * 对外 API
   * ========================================================================== */

  function open(id) {
    const article = TG.data.byId(id);
    if (!article) {
      TG.toast('这篇故事不在本地索引里', 'warn');
      return;
    }
    const el = ui.layer('reader');
    if (el) {
      // 上一次退出动画未播完就重开：立即摘类，直接进入新的入场动画
      el.classList.remove('is-closing');
      clearTimeout(closeTimer);
    }
    currentId = String(article.id);
    speakingIdx = -1;
    TG.state.set({ reader: { id: currentId, paraIdx: -1, scrollTop: 0 } });
    render(article);
    ui.stack.push('reader');
    restoreProgress();
    if (!Array.isArray(article.paragraphs) || !article.paragraphs.length) {
      hydrateBody(article);
    } else if (!article.author_avatar) {
      hydrateMetaOnly(article);
    }
  }

  function finalize() {
    if (currentId) writeProgress();
    currentId = null;
    scrollEl = null;
    progEl = null;
    textEl = null;
    speakingIdx = -1;
    TG.state.set({ reader: { id: null, paraIdx: -1, scrollTop: 0 } });
  }

  function close() {
    const el = ui.layer('reader');
    beginCloseAnim(el);
    ui.stack.pop();
  }

  /**
   * 把某一段滚到视口中间（reduced-motion 时无平滑动画）。
   * @param {number} paraIdx
   */
  function scrollToPara(paraIdx) {
    const body = ui.layer('reader');
    if (!body) return;
    const idx = U.num(paraIdx);
    if (idx === null || idx < 0) return;
    const target = body.querySelector('p[data-para="' + idx + '"]');
    if (!target || typeof target.scrollIntoView !== 'function') return;
    const reduce = typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  }

  /**
   * 播放器调用：高亮当前朗读段并居中滚动。
   * @param {number|null} paraIdx
   */
  function highlight(paraIdx) {
    const body = ui.layer('reader');
    if (!body) return;
    const nodes = body.querySelectorAll('p[data-para]');
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i].classList.remove('is-speaking');
    }
    const idx = U.num(paraIdx);
    if (idx === null || idx < 0) {
      speakingIdx = -1;
      return;
    }
    let target = null;
    for (let i = 0; i < nodes.length; i += 1) {
      if (Number(nodes[i].getAttribute('data-para')) === idx) {
        target = nodes[i];
        break;
      }
    }
    if (!target) return;
    target.classList.add('is-speaking');
    speakingIdx = idx;
    TG.state.set({ reader: { id: currentId, paraIdx: idx } });
    scrollToPara(idx);
  }

  /** 播放器可读取正文容器（只读结构，不改 DOM）。 */
  function element() {
    return textEl;
  }

  /* ==========================================================================
   * 事件
   * ========================================================================== */

  /**
   * 全站同步收藏按钮态：阅读页图标按钮、文末社交按钮、信息流卡片按钮。
   * @param {string} id 变更的文章 id；空串表示全部按当前数据重算
   * @param {boolean|null} saved 目标态；null 时按 TG.data.isSaved 判定
   */
  function syncBookmarkButtons(id, saved) {
    const buttons = document.querySelectorAll('[data-action="bookmark"]');
    for (let i = 0; i < buttons.length; i += 1) {
      const btn = buttons[i];
      const bid = btn.getAttribute('data-id') || '';
      if (id && bid !== String(id)) continue;
      // id 为空（清空收藏）或事件没带 saved 时，一律按真实数据重算
      const state = id && saved !== null ? saved : TG.data.isSaved(bid);
      const isBar = btn.classList.contains('tg-iconbtn');
      // 图标按钮用 is-saved；文字按钮 / 信息流卡片用 is-active
      btn.classList.toggle(isBar ? 'is-saved' : 'is-active', state);
      btn.setAttribute('aria-pressed', state ? 'true' : 'false');
      if (!isBar) {
        const label = btn.querySelector('span');
        if (label) label.textContent = state ? '已收藏' : '收藏';
      }
    }
  }

  ui.on('bookmark', function (el) {
    const id = el.getAttribute('data-id') || currentId;
    if (!id) return;
    const saved = TG.data.toggleSaved(id);
    TG.toast(saved ? '已收藏' : '已取消收藏');
    // 收藏页 / 全站按钮态统一由该事件驱动，立即刷新，不等下一次重渲染
    TG.bus.emit('tg:bookmarks', { id: id, saved: saved });
  });

  // 点击收藏、收藏页移除、清空收藏都会发此事件：统一同步所有收藏按钮。
  TG.bus.on('tg:bookmarks', function (payload) {
    const id = payload && payload.id ? String(payload.id) : '';
    const saved = payload && typeof payload.saved === 'boolean' ? payload.saved : null;
    syncBookmarkButtons(id, saved);
  });

  ui.on('read-listen', function () {
    if (TG.player && typeof TG.player.open === 'function' && currentId) {
      // 已在播这篇：只把全屏面板拉起来，不重头开始（迷你条在层 10，会被阅读页 20 遮住）
      if (TG.player.current() === String(currentId) && TG.player.state() !== 'closed') {
        TG.player.openPanel();
        return;
      }
      TG.player.open(currentId, { autoplay: true });
      return;
    }
    TG.toast('朗读功能即将开放');
  });

  ui.on('like', function (el) {
    const id = el.getAttribute('data-id') || currentId;
    if (TG.social && TG.social.vote && typeof TG.social.vote.tap === 'function') {
      TG.social.vote.tap(id);
      return;
    }
    TG.toast('点赞功能即将开放');
  });

  ui.on('open-comments', function (el) {
    if (TG.social && TG.social.comments && typeof TG.social.comments.open === 'function') {
      TG.social.comments.open(el.getAttribute('data-id') || currentId);
      return;
    }
    TG.toast('评论功能即将开放');
  });

  // 点赞结果（乐观 / 回滚 / 真值）回写阅读页按钮
  TG.bus.on('tg:vote', function (payload) {
    if (!payload || String(payload.id) !== String(currentId)) return;
    applyVote({ up: payload.up, isset_up: payload.issetUp });
  });

  // 层被关闭（返回键 / 关闭按钮）时收尾；先挂退出动画再收尾
  TG.bus.on('tg:layer', function (payload) {
    if (payload && payload.name === 'reader' && !payload.open) {
      beginCloseAnim(ui.layer('reader'));
      finalize();
    }
  });

  // 偏好变化时重刷阅读页背景（照片存在 IndexedDB，必须异步重读）
  TG.bus.on('tg:prefs', function () {
    if (scrollEl) loadPhoto();
  });

  TG.reader = {
    open: open,
    close: close,
    highlight: highlight,
    scrollToPara: scrollToPara,
    element: element,
    /** 照片写入/清除后由面板调用：立刻重刷阅读页背景，用户不必重开文章。 */
    refreshBg: function () {
      loadPhoto();
    },
    current: function () {
      return currentId;
    },
    speaking: function () {
      return speakingIdx;
    }
  };
})(window.TG = window.TG || {});
