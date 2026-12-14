/**
 * ui.js — 视图积木与交互外壳。
 *
 * 职责（单一）：
 *   1. 行模板：f(焦点卡 232) / r(榜单 56) / c(紧凑 64) / d(双行 76+) / t(设置 48)
 *   2. 封面 / 头像 / 缺图占位 / 关键词高亮
 *   3. 三态：skeleton / empty / errorBox
 *   4. 覆盖层压栈（History API + 滚动锁 + 物理返回键）
 *   5. 全局 data-action 事件委托（列表行禁止单独 addEventListener）
 *   6. 顶栏 / tabbar / 降级细条同步
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;

  /* ==========================================================================
   * 1. 图片兜底（capture 阶段捕获，元素被替换后不再报错）
   * ========================================================================== */

  /**
   * img 加载失败 / 空 src → 封面回落到「分类图案封面」，头像回落到首字占位。
   * error 事件不冒泡，但捕获阶段可在 document 上拦到。
   * @param {Event} ev
   */
  function handleImgError(ev) {
    const target = ev.target;
    if (!target || target.tagName !== 'IMG') return;
    const ph = target.getAttribute('data-ph');
    if (ph === null) return;
    const host = target.parentNode;
    if (!host || host.querySelector('.tg-cover__ph, .tg-avatar__ph')) return;
    // B2 主题头像/封面采用懒加载：<img src="default-img.jpg" data-src="真实URL">。
    // src 在 WebView 里会先 404，此时换成 data-src 再试一次，不要直接降级成首字占位。
    const lazySrc = target.getAttribute('data-src');
    if (lazySrc && lazySrc !== target.getAttribute('src') && !target.getAttribute('data-ph-retried')) {
      target.setAttribute('data-ph-retried', '1');
      target.src = lazySrc;
      return;
    }
    // 列表封面：真机 WebView 冷启动时网络栈尚未就绪、或 CDN 首次握手抖动，
    // 首个图片请求可能瞬时失败。旧实现一次 error 就把 <img> 永久替换成首字占位，
    // 用户看到的就是「封面框里没有图」。这里改为先重试真实 URL，再走本地代理回源，
    // 最后才降级为占位 —— 全程只使用 articles.js 里的真实 CDN 地址，不用假图。
    const coverSrc = target.getAttribute('data-cover-src');
    if (coverSrc) {
      const retry = Number(target.getAttribute('data-tg-retry') || '0');
      if (retry < 2) {
        target.setAttribute('data-tg-retry', String(retry + 1));
        // 第一次重试用原 URL（可命中 CDN 缓存）；第二次加时间戳绕开 WebView 的失败缓存。
        target.src = retry === 0 ? coverSrc : coverSrc + (coverSrc.indexOf('?') >= 0 ? '&' : '?') + 'tgretry=' + Date.now();
        return;
      }
      // 直连 CDN 仍失败（设备网络策略 / DNS 拦截）：由本地代理回源同一真实 URL。
      const proxySrc = '/api/image?url=' + encodeURIComponent(coverSrc);
      if (target.getAttribute('src') !== proxySrc) {
        target.src = proxySrc;
        return;
      }
    }
    const span = document.createElement('span');
    if (host.classList.contains('tg-cover')) {
      // 真图三次重试 + 代理回源均失败：也降级成「图案封面」，不再留干巴巴的首字框。
      const cat = target.getAttribute('data-cover-cat') || '灵异';
      host.classList.add('is-art');
      span.className = 'tg-cover__art tg-cover__art--art';
      span.setAttribute('role', 'img');
      span.setAttribute('aria-label', cat + '封面');
      span.innerHTML = '<span class="tg-cover__art-glyph">' + icon('i-moon') + '</span>' +
        '<span class="tg-cover__art-cat">' + esc(cat.slice(0, 2)) + '</span>';
    } else {
      span.className = 'tg-avatar__ph';
      span.textContent = ph;
    }
    target.remove();
    host.appendChild(span);
  }

  /* ==========================================================================
   * 2. 封面 / 头像 / 高亮
   * ========================================================================== */

  /* --------------------------------------------------------------------------
   * 封面源修复：基线 articles.js 是真源、不改；站点自身把视频写进 og:image 的
   * 文章在渲染层按 id 映射到该文章正文里的真实静态图。
   *
   * 取证（2026-12-11，curl 实测）：
   *   - https://www.talkghost.com/130709.html 的 og:image / featured image 均为
   *     https://cdn.talkghost.com/uploads/2026/11/2026111800580147.mp4（视频，非图片）
   *   - 同名 .jpg/.png/.webp/-poster.jpg 全部 CDN 404，站点没有静态 poster
   *   - 正文第一张静态图为 2026111800590436.webp（764×1200，HTTP 200 image/webp），
   *     这是该文章自己的真实图片，用它做封面既真实又与内容相关。
   * ------------------------------------------------------------------------ */
  const SITE_COVER_FIX = {
    '130709': 'https://cdn.talkghost.com/uploads/2026/11/2026111800590436.webp'
  };
  const COVER_VIDEO_RE = /\.(?:mp4|webm|mov|m4v|avi|m3u8)(?:\?|#|$)/i;
  const COVER_PLACEHOLDER_RE = /default-img\.jpe?g(?:[?#]|$)/i;

  /**
   * 取可用的封面真实 URL；视频 / 空值 / 站点默认灰图一律视为「无封面」。
   * @param {Object} article 文章对象
   * @returns {string} 可用 URL，或空字符串
   */
  function coverSrc(article) {
    const id = article && article.id != null ? String(article.id) : '';
    const raw = article && article.image ? String(article.image).trim() : '';
    const usable = raw &&
      !COVER_VIDEO_RE.test(raw) &&
      !COVER_PLACEHOLDER_RE.test(raw) &&
      /^https?:\/\//i.test(raw);
    if (usable) return raw;
    // 只对数据层确实无效的文章应用站点取证修复，不覆盖本来正常的真实 URL。
    return (id && SITE_COVER_FIX[id]) || '';
  }

  /**
   * 生成「像封面」的降级封面：分类配色 + 月色光晕 + 图案 + 图标 + 分类字样。
   * 取代过去干巴巴的首字占位；无图文章看起来仍是一张完整封面。
   * @param {Object} article 文章对象
   * @returns {string} HTML 片段
   */
  function coverArt(article) {
    const cat = catName(article) || '灵异';
    let hash = 0;
    for (let i = 0; i < cat.length; i += 1) hash = (hash * 31 + cat.charCodeAt(i)) % 997;
    const tone = hash % 5;
    const label = cat.slice(0, 2);
    return '<span class="tg-cover__art tg-cover__art--' + tone + '" role="img"' +
      ' aria-label="' + esc(cat) + '封面">' +
      '<span class="tg-cover__art-glyph">' + icon('i-moon') + '</span>' +
      '<span class="tg-cover__art-cat">' + esc(label) + '</span>' +
      '</span>';
  }

  /**
   * 封面（严格 3:4，尺寸由 sizeCls 决定）。
   * 缺图 / 视频源不再渲染首字，而是给一张分类配色的图案封面（coverArt）。
   *
   * 真机 WebView 适配（3.1.3 之后仍报「封面框里没图」的真因对策）：
   *   1. 所有列表封面统一 loading="eager" —— 书库整屏在 display:none 时插入，
   *      真机 WebView 不会在容器转可见后补算 lazy 图；发现页同样不再依赖 lazy。
   *   2. referrerpolicy="no-referrer" —— 页面 origin 是 http://127.0.0.1:端口，
   *      不给 CDN 带本地 Referer，规避防盗链 / WAF 对 localhost Referer 的策略。
   *   3. data-cover-src 保留真实 URL，供失败重试与容器激活后补刷使用（绝不用假图）。
   *
   * @param {Object} item 文章对象
   * @param {string} sizeCls tg-cover--f | --r | --c | --d | --mini
   * @param {{eager?:boolean}} [opts] 保留参数兼容旧调用；现在无论取值都用 eager。
   */
  function cover(item, sizeCls, opts) {
    const article = item || {};
    const src = coverSrc(article);
    const ch = U.firstChar(article.title);
    const cat = catName(article) || '灵异';
    const inner = src
      ? '<img class="tg-cover__img" src="' + esc(src) + '" alt="" loading="eager" decoding="async"' +
        ' referrerpolicy="no-referrer" data-ph="' + esc(ch) + '" data-cover-cat="' + esc(cat) + '"' +
        ' data-cover-src="' + esc(src) + '" data-tg-retry="0">'
      : coverArt(article);
    return '<span class="tg-cover ' + (sizeCls || '') + (src ? '' : ' is-art') + '">' + inner + '</span>';
  }

  /**
   * 容器从 display:none 转可见后补刷未加载的真实封面（每张最多补刷一次）。
   *
   * 真机 WebView 在隐藏容器里发起的图片请求即使失败，也不会在容器可见后自动重试；
   * 这里只处理 naturalWidth===0 的图，已加载的不碰，避免闪烁与重复流量。
   * @param {HTMLElement} root 刚激活的 screen 节点
   * @param {{force?:boolean}} [opts] force=true 时连「仍在加载中」的图也补刷
   *   （用于延迟二次检查：真机 WebView 隐藏容器里的图可能既不完成也不报错）
   */
  function refreshCovers(root, opts) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const force = !!(opts && opts.force);
    const imgs = root.querySelectorAll('img.tg-cover__img');
    for (let i = 0; i < imgs.length; i += 1) {
      const img = imgs[i];
      if (!img.isConnected || img.naturalWidth > 0) continue;
      // 默认只处理已经明确失败（complete=true 但 naturalWidth=0）的图，
      // 不打断正常 in-flight 请求；force 才处理「既不完成也不报错」的悬挂图。
      if (!force && !img.complete) continue;
      const src = img.getAttribute('data-cover-src') || img.getAttribute('src');
      if (!src) continue;
      if (Number(img.getAttribute('data-tg-refresh') || '0') >= 1) continue;
      img.setAttribute('data-tg-refresh', '1');
      img.src = src + (src.indexOf('?') >= 0 ? '&' : '?') + 'tgrefresh=' + Date.now();
    }
  }

  /**
   * 圆形头像（缺图给姓名首字）。
   * @param {string} name
   * @param {string} url
   * @param {string} [sizeCls] tg-avatar--32 | --44 | --56 | --72
   */
  function avatar(name, url, sizeCls) {
    const src = url ? String(url) : '';
    const ch = U.firstChar(name || '灵');
    const inner = src
      ? '<img class="tg-avatar__img" src="' + esc(src) + '" alt="" loading="lazy" decoding="async" data-ph="' + esc(ch) + '">'
      : '<span class="tg-avatar__ph">' + esc(ch) + '</span>';
    return '<span class="tg-avatar ' + (sizeCls || '') + '">' + inner + '</span>';
  }

  /** 关键词高亮（搜索用）。 */
  function mark(text, kw) {
    return U.mark(text, kw);
  }

  /* ==========================================================================
   * 3. meta 文本（真实字段，未知不渲染）
   * ========================================================================== */

  function catName(item) {
    const list = (item && item.categories) || [];
    return list.length ? String(list[0]) : '';
  }

  /** 焦点卡 / 紧凑行：分类 · N 分钟 */
  function metaShort(item) {
    const parts = [];
    const cat = catName(item);
    if (cat) parts.push(cat);
    const minutes = U.num(item && item.readMinutes);
    if (minutes !== null && minutes > 0) parts.push(minutes + ' 分钟');
    return parts.map(esc).join(' · ');
  }

  /** 榜单行：分类 · N 评论（up 未知时不渲染「赞」段，禁止编造） */
  function metaRank(item) {
    const parts = [];
    const cat = catName(item);
    if (cat) parts.push(cat);
    const comments = U.num(item && item.comments);
    if (comments !== null && comments > 0) parts.push(comments + ' 评论');
    return parts.map(esc).join(' · ');
  }

  /** 紧凑行完整 meta：分类 · N 分钟 · N 评论 */
  function metaFull(item) {
    const parts = [];
    const cat = catName(item);
    if (cat) parts.push(cat);
    const minutes = U.num(item && item.readMinutes);
    if (minutes !== null && minutes > 0) parts.push(minutes + ' 分钟');
    const comments = U.num(item && item.comments);
    if (comments !== null && comments > 0) parts.push(comments + ' 评论');
    return parts.map(esc).join(' · ');
  }

  /* ==========================================================================
   * 4. 行模板
   * ========================================================================== */

  /**
   * F 焦点卡：封面 132×176 + 文本区 56 = 232。
   * @param {Object} item
   */
  function rowF(item) {
    return '<button class="tg-fcard" type="button" data-action="open-reader" data-id="' + esc(item.id) + '">' +
      cover(item, 'tg-cover--f') +
      '<span class="tg-fcard__body">' +
        '<span class="tg-fcard__title">' + esc(item.title) + '</span>' +
        '<span class="tg-fcard__meta">' + metaShort(item) + '</span>' +
      '</span>' +
      '</button>';
  }

  /**
   * R 榜单行 h=56：序号 28 + 封面 45×60 + 标题 2 行 + meta。
   * @param {Object} item
   * @param {number} index 0 起
   */
  function rowR(item, index) {
    const rank = Number(index) + 1;
    return '<button class="tg-row tg-row--r" type="button" data-action="open-reader" data-id="' + esc(item.id) + '" data-cat="' + esc(catName(item)) + '">' +
      '<span class="tg-row__num' + (rank <= 3 ? ' is-top' : '') + '">' + U.pad2(rank) + '</span>' +
      cover(item, 'tg-cover--r') +
      '<span class="tg-row__main">' +
        '<span class="tg-row__title">' + esc(item.title) + '</span>' +
        '<span class="tg-row__meta">' + metaRank(item) + '</span>' +
      '</span>' +
      '</button>';
  }

  /**
   * C 紧凑行 h=64：标题 2 行 + meta + 右封面 48×64。
   * @param {Object} item
   * @param {{kw?:string, eager?:boolean}} [opts] kw 存在时标题/摘要做关键词高亮；
   *   eager=true 时封面用加载即取（书库在隐藏容器里一次性插入，lazy 在真机不回填）
   */
  function rowC(item, opts) {
    const o = opts || {};
    const title = o.kw ? mark(item.title, o.kw) : esc(item.title);
    return '<button class="tg-row tg-row--c" type="button" data-action="open-reader" data-id="' + esc(item.id) + '" data-cat="' + esc(catName(item)) + '">' +
      '<span class="tg-row__main">' +
        '<span class="tg-row__title">' + title + '</span>' +
        '<span class="tg-row__meta">' + metaFull(item) + '</span>' +
      '</span>' +
      cover(item, 'tg-cover--c', { eager: o.eager }) +
      '</button>';
  }

  /**
   * D 双行行：封面 64×85 + 标题 2 行 + meta + 进度条（收藏页）。
   * @param {Object} item
   * @param {{showProgress?:boolean}} [opts]
   */
  function rowD(item, opts) {
    const o = opts || {};
    const p = U.num(o.progress);
    const pct = p === null ? null : Math.round(p * 100);
    const bar = pct === null
      ? '<span class="tg-row__meta">' + metaShort(item) + '</span>'
      : '<span class="tg-row__meta">' + metaShort(item) + '</span>' +
        '<span class="tg-row__prog">' +
          '<span class="tg-row__bar"><i class="tg-row__barfill" style="width:' + pct + '%"></i></span>' +
          '<span class="tg-row__pct">' + pct + '%</span>' +
          '<span class="tg-row__go">继续读</span>' +
        '</span>';
    return '<button class="tg-row tg-row--d" type="button" data-action="open-reader" data-id="' + esc(item.id) + '">' +
      cover(item, 'tg-cover--d') +
      '<span class="tg-row__main">' +
        '<span class="tg-row__title">' + esc(item.title) + '</span>' +
        bar +
      '</span>' +
      '</button>';
  }

  /**
   * T 设置行 h=48：单行标题 + 右侧值。
   * @param {string} label
   * @param {string} [value]
   * @param {{action?:string, id?:string, chevron?:boolean, danger?:boolean}} [opts]
   */
  function rowT(label, value, opts) {
    const o = opts || {};
    const tag = o.action ? 'button' : 'div';
    const attrs = o.action
      ? ' type="button" data-action="' + esc(o.action) + '"' + (o.id ? ' data-id="' + esc(o.id) + '"' : '')
      : '';
    return '<' + tag + ' class="tg-row tg-row--t"' + attrs + '>' +
      '<span class="tg-row__label">' + esc(label) + '</span>' +
      (value ? '<span class="tg-row__value' + (o.danger ? ' is-danger' : '') + '">' + esc(value) + '</span>' : '') +
      (o.chevron ? '<span class="tg-row__chev">' + icon('i-chevron') + '</span>' : '') +
      '</' + tag + '>';
  }

  /* ==========================================================================
   * 4b. 信息流模板（X 风格） —— 精选大卡 + 帖子行
   * ========================================================================== */

  /** 摘要：真实 excerpt 优先，缺失时取正文第二段（比第一段更像导语）。 */
  function feedExcerpt(item) {
    const raw = String((item && item.excerpt) || '').trim();
    if (raw) return raw;
    const paragraphs = (item && item.paragraphs) || [];
    for (let i = 0; i < paragraphs.length; i += 1) {
      const text = String(paragraphs[i] || '').trim();
      if (text.length >= 12) return text;
    }
    return '';
  }

  /** 列表时间：同年显示 "MM-DD"，跨年显示 "YYYY-MM-DD"。 */
  function feedTime(item) {
    const date = U.parseDate(item && item.date);
    if (!date.getTime()) return '';
    const now = new Date();
    const md = U.pad2(date.getMonth() + 1) + '-' + U.pad2(date.getDate());
    return date.getFullYear() === now.getFullYear() ? md : date.getFullYear() + '-' + md;
  }

  /** 点赞态文案：未登录 / 无真值 → 只给「赞」，禁止编造数字。 */
  function likeLabel(item, vote) {
    const up = vote ? U.num(vote.up) : null;
    return up !== null && up > 0 ? String(up) : '赞';
  }

  /**
   * 精选大卡：封面 16:9 满宽 + 标题 17 宋体 + meta 一行。
   * @param {Object} item
   */
  function rowHero(item) {
    const media = item.image
      ? '<span class="tg-hero__media">' + cover(item, 'tg-cover--wide') + '</span>'
      : '';
    return '<article class="tg-hero" data-id="' + esc(item.id) + '">' +
      '<button class="tg-hero__hit" type="button" data-action="open-reader" data-id="' + esc(item.id) + '">' +
        media +
        '<span class="tg-hero__title">' + esc(item.title) + '</span>' +
        '<span class="tg-hero__meta">' +
          esc([metaFull(item), (item.author || '佚名')].filter(Boolean).join(' · ')) +
        '</span>' +
      '</button>' +
      '</article>';
  }

  /**
   * X 风格帖子行：头像 + 昵称·时间 / 标题 / 摘要 / 可选封面 / 动作行。
   * @param {Object} item
   * @param {{vote?:{up:number|null,isset_up:boolean}, saved?:boolean, excerpt?:string}} [opts]
   */
  function rowPost(item, opts) {
    const o = opts || {};
    const id = esc(item.id);
    const excerpt = String(o.excerpt === undefined ? feedExcerpt(item) : o.excerpt).trim();
    const media = item.image
      ? '<button class="tg-post__media" type="button" data-action="open-reader" data-id="' + id + '" aria-label="' + esc(item.title) + '">' +
        cover(item, 'tg-cover--wide2') + '</button>'
      : '';
    const comments = U.num(item.comments);
    const likeText = likeLabel(item, o.vote);
    const liked = !!(o.vote && o.vote.isset_up);
    return '<article class="tg-post' + (item.image ? ' has-media' : '') + '" data-id="' + id + '">' +
      '<div class="tg-post__head">' +
        avatar(item.author || '灵', item.author_avatar, 'tg-avatar--32') +
        '<span class="tg-post__who">' +
          '<span class="tg-post__name">' + esc(item.author || '佚名') + '</span>' +
          '<span class="tg-post__time">' + esc(feedTime(item)) + '</span>' +
        '</span>' +
      '</div>' +
      '<button class="tg-post__body" type="button" data-action="open-reader" data-id="' + id + '">' +
        '<span class="tg-post__title">' + esc(item.title) + '</span>' +
        (excerpt ? '<span class="tg-post__excerpt">' + esc(excerpt) + '</span>' : '') +
      '</button>' +
      media +
      '<div class="tg-post__actions">' +
        '<button class="tg-post__act" type="button" data-action="open-comments" data-id="' + id + '" aria-label="查看评论">' +
          icon('i-chat') + '<span>' + (comments !== null && comments > 0 ? comments : '评论') + '</span></button>' +
        '<button class="tg-post__act' + (liked ? ' is-active' : '') + '" type="button" data-action="like" data-id="' + id + '" aria-label="点赞">' +
          icon('i-like') + '<span data-ref="likeLabel">' + esc(likeText) + '</span></button>' +
        '<button class="tg-post__act' + (o.saved ? ' is-active' : '') + '" type="button" data-action="bookmark" data-id="' + id + '" aria-label="收藏">' +
          icon('i-bookmark') + '<span>' + (o.saved ? '已收藏' : '收藏') + '</span></button>' +
        '<button class="tg-post__act" type="button" data-action="share" data-id="' + id + '" aria-label="分享">' +
          icon('i-share') + '<span>分享</span></button>' +
      '</div>' +
      '</article>';
  }

  /* ==========================================================================
   * 5. 三态与结束行
   * ========================================================================== */

  /** 骨架屏（唯一允许的无限动画：opacity .5→.85）。 */
  function skeleton(kind) {
    const rows = function (cls, n) {
      let out = '';
      for (let i = 0; i < n; i += 1) out += '<div class="tg-sk ' + cls + '"></div>';
      return out;
    };
    const head = '<div class="tg-sk tg-sk--head"></div>';
    if (kind === 'library') {
      return '<div class="tg-sk-wrap" aria-hidden="true">' +
        '<div class="tg-sk-grid">' + rows('tg-sk--cell', 4) + '</div>' +
        head + rows('tg-sk--c', 6) + '</div>';
    }
    if (kind === 'saved') {
      return '<div class="tg-sk-wrap" aria-hidden="true">' + rows('tg-sk--seg', 1) + head + rows('tg-sk--d', 4) + '</div>';
    }
    if (kind === 'me') {
      return '<div class="tg-sk-wrap" aria-hidden="true">' + rows('tg-sk--account', 1) + rows('tg-sk--panel', 1) + rows('tg-sk--t', 5) + '</div>';
    }
    if (kind === 'topic') {
      return '<div class="tg-sk-wrap" aria-hidden="true">' +
        rows('tg-sk--head', 1) + rows('tg-sk--f', 1) +
        rows('tg-sk--head', 1) + rows('tg-sk--f', 1) +
        rows('tg-sk--head', 1) + rows('tg-sk--f', 1) + '</div>';
    }
    if (kind === 'comment') {
      return '<div class="tg-sk-wrap" aria-hidden="true">' + rows('tg-sk--c', 5) + '</div>';
    }
    return '<div class="tg-sk-wrap" aria-hidden="true">' +
      head + rows('tg-sk--f', 1) + head + rows('tg-sk--r', 3) + head + rows('tg-sk--c', 4) + '</div>';
  }

  /**
   * 空态。
   * @param {{icon?:string, title:string, desc?:string, action?:{label:string, action:string, id?:string}}} opt
   */
  function empty(opt) {
    const o = opt || {};
    let action = '';
    if (o.action) {
      action = '<button class="tg-btn tg-btn--primary" type="button" data-action="' + esc(o.action.action) + '"' +
        (o.action.id ? ' data-id="' + esc(o.action.id) + '"' : '') + '>' + esc(o.action.label) + '</button>';
    }
    return '<div class="tg-empty">' +
      '<span class="tg-empty__icon">' + icon(o.icon || 'i-bookmark') + '</span>' +
      '<div class="tg-empty__title">' + esc(o.title || '') + '</div>' +
      (o.desc ? '<div class="tg-empty__desc">' + esc(o.desc) + '</div>' : '') +
      action +
      '</div>';
  }

  /**
   * 错误态（带重试，按钮 h=44）。
   * @param {{title?:string, desc?:string, view?:string, label?:string}} opt
   */
  function errorBox(opt) {
    const o = opt || {};
    return '<div class="tg-error">' +
      '<span class="tg-error__icon">' + icon('i-refresh') + '</span>' +
      '<div class="tg-error__title">' + esc(o.title || '内容没加载出来') + '</div>' +
      (o.desc ? '<div class="tg-error__desc">' + esc(o.desc) + '</div>' : '') +
      '<button class="tg-btn tg-btn--primary" type="button" data-action="retry" data-view="' + esc(o.view || '') + '">' +
      esc(o.label || '重新加载') + '</button>' +
      '</div>';
  }

  /** 列表结束行 h=56。 */
  function endRow(text) {
    return '<div class="tg-end">' + esc(text || '') + '</div>';
  }

  /* ==========================================================================
   * 6. 覆盖层压栈（History API）
   * ========================================================================== */

  const LAYER_NAMES = ['reader', 'comments', 'author', 'player', 'search', 'sheet', 'auth', 'circle', 'message', 'myposts'];
  let seq = 0;
  let pendingCloses = 0;
  let lockedScroll = 0;

  /** @param {string} name */
  function layer(name) {
    if (LAYER_NAMES.indexOf(name) < 0) return null;
    return document.getElementById('layer-' + name);
  }

  function lockScroll() {
    const main = document.getElementById('mainScroll');
    if (!main) return;
    lockedScroll = main.scrollTop;
    main.classList.add('is-locked');
  }

  function unlockScroll() {
    const main = document.getElementById('mainScroll');
    if (!main) return;
    main.classList.remove('is-locked');
    U.raf(function () {
      main.scrollTop = lockedScroll;
    });
  }

  /** 关闭最上层（纯 DOM + state，不涉及 history）。 */
  function closeTop() {
    const list = TG.state.get('overlay').slice();
    const top = list.pop();
    if (!top) return null;
    TG.state.set({ overlay: list });
    const el = layer(top.name);
    if (el) {
      el.classList.remove('is-open');
      el.setAttribute('aria-hidden', 'true');
    }
    if (!list.length) unlockScroll();
    TG.bus.emit('tg:layer', { name: top.name, open: false, depth: list.length });
    return top;
  }

  const stack = {
    /**
     * 压入一层。同名顶层不重复压栈。
     * @param {string} name
     * @param {Object} [opts]
     */
    push: function (name, opts) {
      const list = TG.state.get('overlay').slice();
      const top = list[list.length - 1];
      if (top && top.name === name) return;
      seq += 1;
      list.push({ name: name, seq: seq, opts: opts || {} });
      TG.state.set({ overlay: list });
      const el = layer(name);
      if (el) {
        el.classList.add('is-open');
        el.setAttribute('aria-hidden', 'false');
      }
      if (list.length === 1) lockScroll();
      try {
        window.history.pushState({ tg: name, seq: seq }, '');
      } catch (err) {
        /* file:// 或沙箱环境忽略 */
      }
      TG.bus.emit('tg:layer', { name: name, open: true, depth: list.length });
    },
    /** 关闭最上层（会同步回退一条 history，保持返回键语义一致）。 */
    pop: function () {
      if (!TG.state.get('overlay').length) return;
      const hasState = window.history.state && window.history.state.tg;
      closeTop();
      if (hasState) {
        pendingCloses += 1;
        window.history.back();
      }
    },
    /** 一次性关闭全部层。 */
    popAll: function () {
      let guard = 0;
      while (TG.state.get('overlay').length && guard < 8) {
        const hasState = window.history.state && window.history.state.tg;
        closeTop();
        if (hasState) {
          pendingCloses += 1;
          window.history.back();
        }
        guard += 1;
      }
    },
    top: function () {
      const list = TG.state.get('overlay');
      return list.length ? list[list.length - 1] : null;
    }
  };

  /** 物理返回键 / 浏览器 back：关闭最上层；栈空回到发现页。 */
  function onPopState() {
    if (pendingCloses > 0) {
      pendingCloses -= 1;
      return;
    }
    if (TG.state.get('overlay').length) {
      closeTop();
      return;
    }
    TG.state.set({ tab: 'discover' });
    TG.bus.emit('tg:tab', 'discover');
    try {
      window.history.pushState({ tg: 'root', seq: 0 }, '');
    } catch (err) {
      /* ignore */
    }
  }

  /* ==========================================================================
   * 7. 事件委托
   * ========================================================================== */

  const handlers = new Map();

  /**
   * 注册 data-action 处理器（全站唯一绑定入口）。
   * @param {string} action
   * @param {(el:Element, ev:Event)=>void} fn
   */
  function on(action, fn) {
    handlers.set(String(action), fn);
  }

  function onClick(ev) {
    const target = ev.target;
    if (!target || typeof target.closest !== 'function') return;
    const el = target.closest('[data-action]');
    if (!el) return;
    const action = el.getAttribute('data-action');
    const fn = handlers.get(action);
    if (!fn) return;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    ev.preventDefault();
    fn(el, ev);
  }

  /* ==========================================================================
   * 8. 顶栏 / tabbar / 降级细条
   * ========================================================================== */

  function iconBtn(btn) {
    const b = btn || {};
    // 文案按钮（发帖页右上「发布」）：沿用原型 .cp-publish，不走图标按钮的圆形命中区
    if (b.text) {
      return '<button class="cp-publish" type="button" aria-label="' + esc(b.label || b.text) + '"' +
        ' data-action="' + esc(b.action || 'noop') + '">' + esc(b.text) + '</button>';
    }
    return '<button class="tg-iconbtn" type="button" aria-label="' + esc(b.label || '') + '"' +
      ' data-action="' + esc(b.action || 'noop') + '"' +
      (b.layer ? ' data-layer="' + esc(b.layer) + '"' : '') +
      (b.id ? ' data-id="' + esc(b.id) + '"' : '') +
      (b.pressed ? ' aria-pressed="true"' : '') +
      '>' + icon(b.icon || 'i-chevron') + '</button>';
  }

  /**
   * 顶栏三形态之一：brand / title / layer(title+back+actions)。
   * @param {{mode?:string, title?:string, actions?:Array, back?:Object}} cfg
   */
  function topbar(cfg) {
    const el = document.getElementById('topbar');
    if (!el) return;
    const c = cfg || {};
    const actions = (c.actions || []).map(iconBtn).join('');
    let left;
    if (c.mode === 'brand') {
      // v4.1：官网红色图形标内联 SVG，断网也能显示；禁止外部 <img src>
      left = '<div class="tg-topbar__brand">' +
        '<svg class="site-mark" aria-label="中国灵异网" viewBox="0 0 132 141.73"><use href="#i-site-logo"/></svg>' +
        '<span class="tg-topbar__name">' + esc(c.title || '中国灵异网') + '</span>' +
        '</div>';
    } else {
      left = '<h1 class="tg-topbar__title">' + esc(c.title || '') + '</h1>';
    }
    el.innerHTML = (c.back ? iconBtn(c.back) : '') + left +
      '<div class="tg-topbar__actions">' + actions + '</div>';
  }

  /** 同步 tabbar 选中态。 */
  function tabbar(tab) {
    const el = document.getElementById('tabbar');
    if (!el) return;
    const buttons = el.querySelectorAll('.tg-tab');
    for (let i = 0; i < buttons.length; i += 1) {
      const isActive = buttons[i].getAttribute('data-tab') === tab;
      buttons[i].classList.toggle('is-active', isActive);
      buttons[i].setAttribute('aria-current', isActive ? 'page' : 'false');
    }
  }

  /**
   * 顶栏下 32px 降级细条。
   * @param {string} text 空串 = 隐藏
   * @param {string} [kind] 'warn' | ''
   */
  function setNotice(text, kind) {
    const el = document.getElementById('notice');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'tg-notice';
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.className = 'tg-notice' + (kind ? ' tg-notice--' + kind : '');
  }

  /** 收集某一容器内的 data-ref 元素。 */
  function refs(root) {
    const scope = root || document;
    const out = {};
    const nodes = scope.querySelectorAll('[data-ref]');
    for (let i = 0; i < nodes.length; i += 1) {
      out[nodes[i].getAttribute('data-ref')] = nodes[i];
    }
    return out;
  }

  /** 绑定全局监听（app.js 启动时调用一次）。 */
  function init() {
    document.addEventListener('error', handleImgError, true);
    document.addEventListener('click', onClick, false);
    window.addEventListener('popstate', onPopState);
    try {
      window.history.replaceState({ tg: 'root', seq: 0 }, '');
    } catch (err) {
      /* ignore */
    }
  }

  TG.ui = {
    icon: icon,
    cover: cover,
    refreshCovers: refreshCovers,
    avatar: avatar,
    mark: mark,
    metaShort: metaShort,
    metaRank: metaRank,
    metaFull: metaFull,
    catName: catName,
    row: { f: rowF, a: rowF, r: rowR, c: rowC, d: rowD, t: rowT, hero: rowHero, post: rowPost },
    feed: { excerpt: feedExcerpt, time: feedTime, likeLabel: likeLabel },
    skeleton: skeleton,
    empty: empty,
    errorBox: errorBox,
    endRow: endRow,
    stack: stack,
    layer: layer,
    lockScroll: lockScroll,
    unlockScroll: unlockScroll,
    on: on,
    topbar: topbar,
    tabbar: tabbar,
    setNotice: setNotice,
    refs: refs,
    iconBtn: iconBtn,
    init: init
  };
})(window.TG = window.TG || {});
