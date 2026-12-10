/**
 * circle.js — 灵异圈（B2 主题「圈子」移植）。
 *
 * 数据真源是 talkghost.com 的 b2/v1 圈子接口，全部经 TG.api.call 走本地代理
 * （/api/call → b2/v1/<endpoint>，Bearer token 转发），与站点完全一致，
 * App 不做任何本地伪造。
 *
 * 对外契约：
 *   TG.circle.mount(root)              挂载圈子 Tab 屏幕
 *   TG.circle.update()                 刷新当前圈子动态流
 *   TG.circle.openTopic(topicId)      打开动态详情 + 评论（layer-circle）
 *   TG.circle.openPost()              打开发布面板（layer-sheet）
 *   TG.circle.join(circleId)          加入圈子
 *
 * 接口映射（endpoint 即 b2/v1 下的路径）：
 *   getCircleTopCats     圈子分类        {circle_id}
 *   getAllCircleData     圈子列表        {tag, paged}
 *   getTopicList         动态流          {paged, circle_id, type, order_by, role, file, author}
 *   getDataByTopicId     动态详情        {topic_id}
 *   topicVote            点赞            {topic_id, index}
 *   getTopicCommentList  评论列表        {topicId, paged, orderBy}（orderBy 仅 ASC|DESC）
 *   commentSubmit        提交评论        {comment_post_ID, comment, comment_parent}
 *   insertCircleTopic    发布动态        {type, circle, title, content}
 *   joinCircle           加入圈子        {circle_id}
 *   getCurrentUserCircleData  当前用户圈子数据 {}
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  const PAGE_SIZE = 20;
  const MAX_CONTENT = 2000;

  /**
   * 站点 getTopicCommentList 的 orderBy 枚举只有 ASC / DESC。
   * 实测（2026-12-10）：orderBy:'new' → 403 circle_error「参数错误」，
   * 不传 orderBy → 403 circle_error「错误的参数」，只有 ASC/DESC 返回 200。
   * 因此这里维护白名单，白名单外的值一律回落到 DESC，
   * 杜绝再传出站点不认的排序值导致整块评论永远打不开。
   */
  const COMMENT_ORDER = ['ASC', 'DESC'];
  const COMMENT_ORDER_DEFAULT = 'DESC';

  /* ==========================================================================
   * 状态
   * ========================================================================== */

  /** 圈子列表缓存：{id: {id, name, icon, desc, count, tags}} */
  let circles = [];
  /** 当前选中的圈子 id，0 表示全部/默认。 */
  let currentCircle = 0;
  /** 动态流：{list, paged, pages, locked, loaded} */
  const feed = { list: [], paged: 0, pages: 1, locked: false, loaded: false };
  /** 当前打开的动态详情。 */
  let openTopic = null;
  /**
   * 评论列表状态。
   * locked 是「请求在途」标记；lockTopic 记录这次在途请求属于哪条动态。
   * 用户快速关闭详情再打开另一条动态时必须靠 lockTopic 丢弃过期响应，
   * 否则上一条动态的响应会把 locked 占住，新详情永远停在骨架屏。
   */
  const comments = { list: [], paged: 0, pages: 1, locked: false, lockTopic: 0, error: '' };

  /* ==========================================================================
   * 工具
   * ========================================================================== */

  /** 调用 b2/v1 接口，返回 envelope。 */
  function call(endpoint, params) {
    return TG.api.call(endpoint, params || {});
  }

  /** 数字安全取值。 */
  function num(v) {
    const n = U.num(v);
    return isNaN(n) ? 0 : n;
  }

  /** 时间格式化（相对时间）。 */
  function ago(ts) {
    const t = num(ts);
    if (!t) return '';
    const diff = Math.max(0, Date.now() / 1000 - t);
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
    const d = new Date(t * 1000);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  /** 作者头像（缺省用首字母占位）。 */
  function authorAvatar(a, sizeCls) {
    if (!a) return '';
    const av = a.avatar || a.user_avatar || a.avatar_url || '';
    return ui.avatar(a.name || '客', av, sizeCls || 'tg-avatar--32');
  }

  /** 动态类型标签。 */
  function typeLabel(type) {
    const map = { say: '动态', ask: '求助', guess: '猜测', vote: '投票', card: '卡片' };
    return map[type] || '动态';
  }

  /* ==========================================================================
   * 圈子列表
   * ========================================================================== */

  /**
   * 把站点 getAllCircleData 的分组结构摊平成圈子数组。
   * 站点真实返回：{tags:[...], list:[{tag_name:'≡网站事务≡', list:[{id:219,name:'人文艺术',...}]}]}。
   * 旧实现把「分组」直接当成圈子，导致每个 chip 都是 name='未命名圈子'、id=0，
   * 用户体感就是「灵异圈加载不出来」——这是除 GET/POST 之外的第二个真实根因。
   * @param {*} data
   * @returns {Array<Object>}
   */
  function flattenCircleGroups(data) {
    if (!data || typeof data !== 'object') return [];
    const groups = data.list;
    if (!Array.isArray(groups)) {
      const flat = data.circles || (Array.isArray(data) ? data : []);
      return Array.isArray(flat)
        ? flat.map(function (c) { return normalizeCircle(c); }).filter(Boolean)
        : [];
    }
    const out = [];
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i];
      if (!g || typeof g !== 'object') continue;
      if (Array.isArray(g.list)) {
        for (let j = 0; j < g.list.length; j += 1) {
          const c = normalizeCircle(g.list[j]);
          if (!c) continue;
          c.tag = String(g.tag_name || '');
          out.push(c);
        }
      } else {
        const c = normalizeCircle(g);
        if (c) out.push(c);
      }
    }
    return out;
  }

  /** 拉取圈子列表（getAllCircleData）。 */
  function loadCircles() {
    return call('getAllCircleData', { tag: '', paged: 1 }).then(function (res) {
      if (!res || !res.ok) return [];
      circles = flattenCircleGroups(res.data);
      return circles;
    }).catch(function () {
      return [];
    });
  }

  /** 归一圈子项。 */
  function normalizeCircle(c) {
    if (!c) return null;
    return {
      id: num(c.id || c.circle_id),
      name: String(c.name || c.title || '未命名圈子'),
      icon: c.icon || c.cover || c.image || '',
      desc: String(c.desc || c.description || c.intro || ''),
      count: num(c.count || c.user_count || c.members),
      tags: c.tags || []
    };
  }

  /** 圈子选择条 HTML。 */
  function circleBarHTML() {
    if (!circles.length) {
      return '<div class="tg-circle-bar tg-circle-bar--empty">' +
        '<span class="tg-circle-bar__all is-active" data-action="circle-pick" data-circle="0">全部</span>' +
        '</div>';
    }
    const items = circles.map(function (c) {
      const active = c.id === currentCircle ? ' is-active' : '';
      return '<button class="tg-circle-chip' + active + '" data-action="circle-pick" data-circle="' + c.id + '" type="button">' +
        esc(c.name) +
        '</button>';
    }).join('');
    return '<div class="tg-circle-bar">' +
      '<button class="tg-circle-chip' + (currentCircle === 0 ? ' is-active' : '') + '" data-action="circle-pick" data-circle="0" type="button">全部</button>' +
      items +
      '</div>';
  }

  /* ==========================================================================
   * 动态流
   * ========================================================================== */

  /** 拉取动态流（getTopicList）。 */
  function loadFeed(reset) {
    if (feed.locked) return Promise.resolve();
    feed.locked = true;
    if (reset) {
      feed.paged = 0;
      feed.list = [];
      feed.loaded = false;
    }
    const paged = feed.paged + 1;
    return call('getTopicList', {
      paged: paged,
      circle_id: currentCircle,
      type: 'all',
      // order_by removed: site rejects ANY order_by value with 403 circle_error (verified 2026-12-10)
      role: 'all',
      file: 'all',
      status: '',
      author: 0
    }).then(function (res) {
      feed.locked = false;
      if (!res || !res.ok) {
        feed.loaded = true;
        return;
      }
      const data = res.data || {};
      // 代理 normalizeCallResult 会把站点 {pages, data:[topic...]} 的 data 上抽一层，
      // 因此 res.data 可能本身就是帖子数组（pages 随之丢失）。两种层级都要兼容，
      // 否则 loadFeed 会拿到空数组，用户体感就是「灵异圈动态流抓不到」。
      const list = Array.isArray(res.data)
        ? res.data
        : (data.data || data.list || []);
      const pages = num(data.pages) || 1;
      feed.paged = paged;
      feed.pages = pages;
      feed.list = feed.list.concat(
        (Array.isArray(list) ? list : []).map(normalizeTopic)
      );
      feed.loaded = true;
    }).catch(function () {
      feed.locked = false;
      feed.loaded = true;
    });
  }

  /** 归一动态项。 */
  function normalizeTopic(t) {
    if (!t) return null;
    const a = t.author || t.user || {};
    const meta = t.meta || {};
    const metaVote = meta.vote || {};
    const circle = t.circle || {};
    // 站点真实结构：type 在 t.data.type，投票/评论数在 t.meta，
    // 图片在 t.attachment.image。顶层字段优先，兼容字段上移的改版。
    const rawTime = t.date || t.time || t.created || t.created_at;
    let time = num(rawTime);
    if (!time && meta.ctime) {
      // meta.ctime 是 ISO8601（如 2026-12-02T16:23:16+08:00），
      // 而 date 是中文日期串，不能直接 num，故用 Date.parse 兜底。
      const parsed = Date.parse(meta.ctime);
      if (!isNaN(parsed)) time = Math.floor(parsed / 1000);
    }
    const rawImages = t.images || t.image || t.media ||
      ((t.attachment && (t.attachment.image || t.attachment.images)) || []);
    const images = (Array.isArray(rawImages) ? rawImages : []).map(function (im) {
      if (typeof im === 'string') return im;
      if (!im || typeof im !== 'object') return '';
      return im.url || im.src || im.big_thumb || im.small_thumb || im.file || '';
    }).filter(Boolean);
    return {
      topic_id: num(t.topic_id || t.id),
      title: String(t.title || ''),
      content: String(t.content || t.text || ''),
      type: t.type || (t.data && t.data.type) || 'say',
      author: {
        id: num(a.id || a.user_id),
        name: String(a.name || a.nickname || a.display_name || '匿名'),
        avatar: a.avatar || a.user_avatar || a.avatar_url || ''
      },
      time: time,
      vote: num(t.vote || t.vote_count || t.likes || metaVote.up || 0),
      vote_set: !!(t.isset_up || t.vote_set || t.is_up || metaVote.isset_up),
      comment_count: num(t.comment_count || t.comments || meta.comment || 0),
      circle_id: num(circle.id || t.circle_id || 0),
      circle_name: String(t.circle_name || t.circle_title || circle.name || ''),
      images: images
    };
  }

  /** 动态卡片 HTML。 */
  function topicHTML(t, index) {
    const imgs = [];
    if (t.images && t.images.length) {
      const srcs = t.images.slice(0, 3).map(function (im) {
        const s = typeof im === 'string' ? im : (im.url || im.src || '');
        return s ? '<img class="tg-topic__img" src="' + esc(s) + '" alt="" loading="lazy">' : '';
      }).join('');
      if (srcs) imgs.push('<div class="tg-topic__imgs">' + srcs + '</div>');
    }
    const body = t.content
      ? '<p class="tg-topic__content">' + esc(t.content.slice(0, 300)) + (t.content.length > 300 ? '…' : '') + '</p>'
      : '';
    const title = t.title
      ? '<h3 class="tg-topic__title">' + esc(t.title) + '</h3>'
      : '';
    return '<article class="tg-topic" data-action="circle-open" data-id="' + t.topic_id + '" data-index="' + index + '">' +
      '<header class="tg-topic__head">' +
      '<span class="tg-topic__avatar">' + authorAvatar(t.author) + '</span>' +
      '<div class="tg-topic__meta">' +
      '<span class="tg-topic__author">' + esc(t.author.name) + '</span>' +
      '<span class="tg-topic__time">' + ago(t.time) + (t.circle_name ? ' · ' + esc(t.circle_name) : '') + '</span>' +
      '</div>' +
      '<span class="tg-topic__type">' + typeLabel(t.type) + '</span>' +
      '</header>' +
      title + body + imgs.join('') +
      '<footer class="tg-topic__foot">' +
      '<button class="tg-topic__vote' + (t.vote_set ? ' is-on' : '') + '" data-action="circle-vote" data-id="' + t.topic_id + '" data-index="' + index + '" type="button">' +
      icon('i-like') + '<span>' + t.vote + '</span>' +
      '</button>' +
      '<button class="tg-topic__comment" data-action="circle-open" data-id="' + t.topic_id + '" data-index="' + index + '" type="button">' +
      icon('i-chat') + '<span>' + t.comment_count + '</span>' +
      '</button>' +
      '</footer>' +
      '</article>';
  }

  /** 动态流区域 HTML。 */
  function feedHTML() {
    if (!feed.loaded && !feed.list.length) {
      return ui.skeleton('topic');
    }
    if (!feed.list.length) {
      return ui.empty({
        icon: 'i-chat',
        title: '这个圈子还没有动态',
        desc: '来发第一条，或换个圈子看看'
      });
    }
    const items = feed.list.map(topicHTML).join('');
    let more = '';
    if (feed.paged < feed.pages) {
      more = '<button class="tg-circle-more" data-action="circle-more" type="button">' +
        icon('i-refresh') + '加载更多' + '</button>';
    } else {
      more = '<div class="tg-circle-end">— 已经到底了 —</div>';
    }
    return '<div class="tg-circle-feed" id="circleFeed">' + items + more + '</div>';
  }

  /* ==========================================================================
   * 渲染
   * ========================================================================== */

  /** 挂载圈子 Tab 屏幕。 */
  function mount(root) {
    if (!root) return;
    root.innerHTML =
      '<div class="tg-circle">' +
      '<div class="tg-circle__bar" id="circleBar"></div>' +
      '<div class="tg-circle__post">' +
      '<button class="tg-circle__post-btn" data-action="circle-post" type="button">' +
      icon('i-send') + '<span>发动态</span>' +
      '</button>' +
      '</div>' +
      '<div class="tg-circle__body" id="circleBody"></div>' +
      '</div>';
    renderBar();
    renderBody();
    // 圈子接口需登录态：未登录时引导登录，不空跑请求
    const session = TG.state.get('session');
    if (!session || !session.ok) {
      renderBodyLogin();
      return;
    }
    // 首次进入：拉圈子列表 + 动态流
    loadCircles().then(function () {
      renderBar();
      loadFeed(true).then(function () {
        renderBody();
      });
    });
  }

  /** 未登录时的引导空态。 */
  function renderBodyLogin() {
    const body = document.getElementById('circleBody');
    if (!body) return;
    body.innerHTML = ui.empty({
      icon: 'i-login',
      title: '登录后浏览灵异圈',
      desc: '圈子动态、发布与互动需要登录账号',
      action: { label: '去登录', action: 'circle-login' }
    });
  }

  function renderBar() {
    const bar = document.getElementById('circleBar');
    if (bar) bar.innerHTML = circleBarHTML();
  }

  function renderBody() {
    const body = document.getElementById('circleBody');
    if (body) body.innerHTML = feedHTML();
  }

  /** 刷新（切回 Tab / 下拉 / 登录态到达时调用）。 */
  function update() {
    // 冷启动时 probe 可能晚于 mount：先渲染了登录引导，登录态到达后
    // app.js 的 tg:session 会再调到这里，此时必须真正补拉动态流。
    const session = TG.state.get('session');
    if (!session || !session.ok) {
      renderBodyLogin();
      return;
    }
    if (!feed.loaded) {
      loadFeed(true).then(renderBody);
      return;
    }
    renderBody();
  }

  /* ==========================================================================
   * 交互
   * ========================================================================== */

  /** 选择圈子。 */
  function pickCircle(id) {
    currentCircle = num(id);
    renderBar();
    loadFeed(true).then(renderBody);
  }

  /** 加载更多。 */
  function loadMore() {
    if (feed.locked || feed.paged >= feed.pages) return;
    loadFeed(false).then(renderBody);
  }

  /** 点赞（乐观更新）。 */
  function vote(topicId, index) {
    const t = feed.list[index];
    if (!t) return;
    const wasOn = t.vote_set;
    t.vote_set = !wasOn;
    t.vote = Math.max(0, t.vote + (wasOn ? -1 : 1));
    renderBody();
    call('topicVote', { topic_id: topicId, index: index }).then(function (res) {
      if (!res || !res.ok) {
        // 回滚
        t.vote_set = wasOn;
        t.vote = Math.max(0, t.vote + (wasOn ? 1 : -1));
        renderBody();
        TG.toast('点赞失败，请重试', 'warn');
      }
    }).catch(function () {
      t.vote_set = wasOn;
      t.vote = Math.max(0, t.vote + (wasOn ? 1 : -1));
      renderBody();
      TG.toast('点赞失败，请重试', 'warn');
    });
  }

  /** 打开动态详情 + 评论。 */
  function openTopicDetail(topicId, index) {
    const t = feed.list[index];
    openTopic = t ? {
      topic_id: t.topic_id,
      title: t.title,
      content: t.content,
      author: t.author,
      time: t.time,
      vote: t.vote,
      vote_set: t.vote_set,
      comment_count: t.comment_count,
      circle_name: t.circle_name,
      type: t.type
    } : { topic_id: num(topicId) };
    comments.list = [];
    comments.paged = 0;
    comments.pages = 1;
    comments.error = '';
    renderTopicLayer();
    ui.stack.push('circle');
    loadComments(true);
  }

  /** 动态详情层 HTML。 */
  function renderTopicLayer() {
    const el = ui.layer('circle');
    if (!el) return;
    const t = openTopic;
    if (!t) {
      el.innerHTML = '';
      return;
    }
    const body = t.content
      ? '<div class="tg-ctopic__content">' + esc(t.content) + '</div>'
      : '<div class="tg-ctopic__content tg-ctopic__content--empty">（无正文）</div>';
    el.innerHTML =
      '<div class="tg-layer__head">' +
      '<button class="tg-layer__close" data-action="close" data-layer="circle" type="button">' + icon('i-close') + '</button>' +
      '<h2 class="tg-layer__title">动态详情</h2>' +
      '</div>' +
      '<div class="tg-layer__body tg-ctopic">' +
      '<header class="tg-ctopic__head">' +
      '<span class="tg-ctopic__avatar">' + authorAvatar(t.author) + '</span>' +
      '<div class="tg-ctopic__meta">' +
      '<span class="tg-ctopic__author">' + esc(t.author ? t.author.name : '匿名') + '</span>' +
      '<span class="tg-ctopic__time">' + ago(t.time) + (t.circle_name ? ' · ' + esc(t.circle_name) : '') + '</span>' +
      '</div>' +
      '</header>' +
      (t.title ? '<h3 class="tg-ctopic__title">' + esc(t.title) + '</h3>' : '') +
      body +
      '<footer class="tg-ctopic__foot">' +
      '<button class="tg-ctopic__vote' + (t.vote_set ? ' is-on' : '') + '" data-action="circle-vote-detail" type="button">' +
      icon('i-like') + '<span>' + t.vote + '</span>' +
      '</button>' +
      '<span class="tg-ctopic__count">' + t.comment_count + ' 条评论</span>' +
      '</footer>' +
      '<div class="tg-ctopic__comments" id="cComments">' + ui.skeleton('comment') + '</div>' +
      '<div class="tg-ctopic__reply">' +
      '<input class="tg-ctopic__input" id="cReplyInput" type="text" placeholder="写下你的评论…" maxlength="500">' +
      '<button class="tg-ctopic__send" data-action="circle-reply" type="button">' + icon('i-send') + '</button>' +
      '</div>' +
      '</div>';
    // 重新渲染详情层（如详情内点赞）时保留已加载的评论，
    // 否则评论会被骨架屏覆盖且不再触发拉取，用户体感同样是「评论打不开」。
    if (comments.list.length || comments.error) {
      if (comments.error) renderCommentsError();
      else renderComments();
    }
  }

  /* ==========================================================================
   * 评论归一
   * ========================================================================== */

  /** 排序值白名单归一：非法值回落到 DESC（站点只认 ASC / DESC）。 */
  function safeOrderBy(v) {
    const s = String(v || '').toUpperCase();
    return COMMENT_ORDER.indexOf(s) >= 0 ? s : COMMENT_ORDER_DEFAULT;
  }

  /** 详情层是否仍停在指定动态上（用户可能已关闭或切到别的动态）。 */
  function isCurrentTopic(topicId) {
    return !!openTopic && num(openTopic.topic_id) === num(topicId);
  }

  /** 从站点 date 字段的 HTML 片段里抽 datetime（如 `<time datetime="2026-12-06 08:55:37">`）。 */
  function pickDatetime(html) {
    const m = /datetime\s*=\s*["']([^"']+)["']/i.exec(String(html || ''));
    return m ? m[1] : '';
  }

  /**
   * 归一评论时间 → 秒级时间戳。
   * 站点 getTopicCommentList 的真实字段是 `__date`（'YYYY-MM-DD HH:mm:ss' 字符串），
   * `_date`（人类可读，如「12月6日」），`date` 是 HTML 片段而不是时间戳，
   * 旧实现 `num(c.date)` 必然得到 0，渲染出来就是 1970 年 / 空白。
   * 解析失败统一返回 0，渲染层遇到 0 直接不渲染时间，绝不出现 NaN / 1970。
   * @param {Object} c 站点原始评论
   * @returns {number} 秒级时间戳，无法解析为 0
   */
  function commentTime(c) {
    if (!c || typeof c !== 'object') return 0;
    const candidates = [c.__date, c._date, pickDatetime(c.date), c.date, c.time, c.created];
    for (let i = 0; i < candidates.length; i += 1) {
      const v = candidates[i];
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'number') {
        if (v > 0) return v > 1e11 ? Math.floor(v / 1000) : v;
        continue;
      }
      const s = String(v);
      if (/^\d+$/.test(s)) {
        const n = num(s);
        if (n > 0) return n > 1e11 ? Math.floor(n / 1000) : n;
        continue;
      }
      // 'YYYY-MM-DD HH:mm:ss' 在部分 WebView 里 Date.parse 会 fail，先规范成近似 ISO。
      const iso = s.replace(' ', 'T');
      let parsed = Date.parse(iso);
      if (isNaN(parsed)) parsed = Date.parse(s);
      if (!isNaN(parsed)) return Math.floor(parsed / 1000);
    }
    return 0;
  }

  /** 文案里是否含中文（站点原始错误多为英文 code 串，不宜直接展示给用户）。 */
  function hasCJK(s) {
    return /[\u4e00-\u9fa5]/.test(String(s || ''));
  }

  /**
   * 把评论接口失败归一成用户可读的中文文案。
   * 403（circle_error 参数错误）不再暴露站点原始英文硬报错。
   * @param {Object} res api.js 的 envelope {ok, status, message, reason}
   * @returns {string}
   */
  function commentErrorText(res) {
    const status = num(res && res.status);
    const reason = String((res && res.reason) || '');
    const msg = String((res && res.message) || '');
    if (status === 401 || reason === 'auth') return '请先登录之后再查看评论';
    if (status === 403 || reason === 'param') return '评论暂时打不开，请稍后重试';
    if (status === 0 || reason === 'network') return '网络不太稳定，请稍后重试';
    if (status === 404) return '这条动态的评论接口不可用';
    return hasCJK(msg) ? msg : '评论加载失败，请稍后重试';
  }

  /* ==========================================================================
   * 评论拉取 / 渲染
   * ========================================================================== */

  /**
   * 拉取评论（getTopicCommentList）。
   * 改动要点：
   *   1. orderBy 只传站点认识的 ASC / DESC（原 'new' 直接 403，评论永远空）；
   *   2. 失败必须收敛成可见错误态，不能 return 走人把骨架屏留在屏幕上；
   *   3. 过期响应（已切到别的动态）必须丢弃，避免污染当前详情。
   * @param {boolean} reset true = 从第一页重新拉取
   * @returns {Promise<void>}
   */
  function loadComments(reset) {
    if (!openTopic) return Promise.resolve();
    const topicId = num(openTopic.topic_id);
    // 同一条动态的在途请求去重；属于上一条动态的在途请求不拦，否则新详情会一直停在骨架屏。
    if (comments.locked && comments.lockTopic === topicId) return Promise.resolve();
    comments.locked = true;
    comments.lockTopic = topicId;
    comments.error = '';
    if (reset) {
      comments.paged = 0;
      comments.list = [];
      comments.pages = 1;
      renderCommentsSkeleton();
    }
    const paged = comments.paged + 1;
    return call('getTopicCommentList', {
      topicId: openTopic.topic_id,
      paged: paged,
      // 默认 DESC；将来若要支持排序切换，只往 openTopic.orderBy 塞 'ASC'|'DESC'，
      // 白名单会把 'new' 这类站点不认的值兜回 DESC。
      orderBy: safeOrderBy(openTopic.orderBy)
    }).then(function (res) {
      // 已切到别的动态：这次响应整包丢弃，locked 属于当前在途请求，不能在这里清。
      if (comments.lockTopic !== topicId) return;
      comments.locked = false;
      if (!res || !res.ok) {
        // 失败必须收敛成可见状态（覆盖骨架屏），否则用户只看到「打不开」。
        handleCommentsFailure(commentErrorText(res));
        return;
      }
      const data = res.data || {};
      // 与 loadFeed 同理：代理可能已把站点 data 上抽一层，res.data 本身就是评论数组。
      const list = Array.isArray(res.data)
        ? res.data
        : (data.data || data.list || data.comments || []);
      const pages = num(data.pages);
      comments.paged = paged;
      // pages 为 0 是站点明确的「没有更多」，不要兜成 1 造成永远显示「加载更多」。
      comments.pages = pages;
      comments.list = comments.list.concat(
        (Array.isArray(list) ? list : []).map(normalizeComment).filter(Boolean)
      );
      if (isCurrentTopic(topicId)) renderComments();
    }).catch(function () {
      if (comments.lockTopic !== topicId) return;
      comments.locked = false;
      handleCommentsFailure('网络不太稳定，请稍后重试');
    });
  }

  /**
   * 评论拉取失败的 UI 收敛。
   * 没有数据时落成可见错误态（覆盖骨架屏）；已有评论时（「加载更多」失败）
   * 只 toast 提示，不能把用户已经看到的评论整块覆盖掉。
   * @param {string} message 可读中文文案
   */
  function handleCommentsFailure(message) {
    const text = message || '评论加载失败，请稍后重试';
    if (comments.list.length) {
      comments.error = '';
      TG.toast(text, 'warn');
      return;
    }
    comments.error = text;
    renderCommentsError();
  }

  /**
   * 归一评论项。
   * 站点真实字段（b2/v1 getTopicCommentList，实测 2026-12-10）：
   *   comment_ID / comment_content / comment_author{name,avatar,avatar_webp} /
   *   __date(字符串) / _date(人类可读) / date(HTML 片段) / parent / child_comments{list,...}
   * 旧实现读的是 comment_id / content / author / date(当时间戳)，全部对不上，
   * 结果渲染出「匿名 + 空内容 + 无时间」。旧字段保留为兜底以兼容改版。
   * @param {Object} c
   * @returns {Object|null} {id, content, author, time, parent, children}
   */
  function normalizeComment(c) {
    if (!c || typeof c !== 'object') return null;
    const a = c.comment_author || c.author || c.user || {};
    const rawChildren = (c.child_comments && c.child_comments.list) || c.children || [];
    const children = (Array.isArray(rawChildren) ? rawChildren : [])
      .map(normalizeComment)
      .filter(Boolean);
    return {
      id: num(c.comment_ID || c.comment_id || c.id),
      content: String(c.comment_content || c.content || c.comment || c.text || ''),
      author: {
        name: String(a.name || a.nickname || a.display_name || '匿名'),
        avatar: a.avatar || a.avatar_webp || a.user_avatar || a.avatar_url || ''
      },
      time: commentTime(c),
      parent: num(c.parent || c.comment_parent || 0),
      children: children
    };
  }

  /** 渲染评论骨架屏（重置拉取时占位；失败态会把它覆盖掉）。 */
  function renderCommentsSkeleton() {
    const box = document.getElementById('cComments');
    if (!box) return;
    box.innerHTML = ui.skeleton('comment');
  }

  /**
   * 渲染评论错误态。
   * 原实现在拿到 !res.ok 时直接 return，骨架屏永远不消失、也没有任何提示，
   * 用户看到的就是「评论打不开」。任何失败都必须收敛到这个可见状态。
   */
  function renderCommentsError() {
    const box = document.getElementById('cComments');
    if (!box) return;
    box.innerHTML = ui.empty({
      icon: 'i-chat',
      title: '评论加载失败',
      desc: comments.error || '下拉重试',
      action: { label: '重新加载', action: 'circle-comments-retry' }
    });
  }

  /**
   * 单条评论 HTML（复用 .tg-comment 结构）。
   * @param {Object} c 归一后的评论
   * @param {boolean} isChild true = 二级回复（加 tg-comment--child 并用间距变量缩进）
   * @returns {string}
   */
  function commentHTML(c, isChild) {
    if (!c) return '';
    const name = (c.author && c.author.name) ? c.author.name : '匿名';
    const time = ago(c.time);
    // styles.css 里暂无 tg-comment--child 规则，缩进用现有间距变量内联，
    // 避免为一行缩进去改 3 份 styles.css 与版本号（版本由主理人统一收紧）。
    const cls = 'tg-comment' + (isChild ? ' tg-comment--child' : '');
    const style = isChild ? ' style="margin-left: var(--sp-5)"' : '';
    // 正文为空时不留空 <p>，给占位文案，避免出现空瘪的评论行。
    const text = c.content
      ? esc(c.content)
      : '（这条评论没有文字内容）';
    return '<div class="' + cls + '"' + style + '>' +
      '<span class="tg-comment__avatar">' + ui.avatar(name, (c.author && c.author.avatar) || '', 'tg-avatar--32') + '</span>' +
      '<div class="tg-comment__body">' +
      '<div class="tg-comment__meta">' +
      '<span>' + esc(name) + '</span>' +
      (time ? '<span>' + time + '</span>' : '') +
      '</div>' +
      '<p class="tg-comment__text">' + text + '</p>' +
      '</div>' +
      '</div>';
  }

  /** 渲染评论列表。 */
  function renderComments() {
    const box = document.getElementById('cComments');
    if (!box) return; // 详情层已关闭：安全返回
    if (!comments.list.length) {
      box.innerHTML = ui.empty({ icon: 'i-chat', title: '还没有评论', desc: '来抢沙发' });
      return;
    }
    const html = [];
    for (let i = 0; i < comments.list.length; i += 1) {
      const c = comments.list[i];
      if (!c) continue;
      const kids = (c.children || []).filter(function (k) { return k && k.content; });
      // 既没有正文也没有回复的评论直接跳过，不渲染空行。
      if (!c.content && !kids.length) continue;
      html.push(commentHTML(c, false));
      // 二级回复只展开一层，与主评论同级插在评论容器里以复用容器的 gap 间距。
      for (let j = 0; j < kids.length; j += 1) {
        html.push(commentHTML(kids[j], true));
      }
    }
    if (!html.length) {
      box.innerHTML = ui.empty({ icon: 'i-chat', title: '还没有评论', desc: '来抢沙发' });
      return;
    }
    let more = '';
    // pages 为 0 表示站点明确返回「没有评论」（{list:[],pages:0}），不要显示「加载更多」。
    if (comments.pages > 0 && comments.paged < comments.pages) {
      more = '<button class="tg-circle-more" data-action="circle-comments-more" type="button">' +
        icon('i-refresh') + '加载更多评论' + '</button>';
    }
    box.innerHTML = html.join('') + more;
  }

  /** 提交评论（commentSubmit）。 */
  function submitReply() {
    if (!openTopic) return;
    const input = document.getElementById('cReplyInput');
    if (!input) return;
    const text = (input.value || '').trim();
    if (!text) {
      TG.toast('评论内容不能为空', 'warn');
      return;
    }
    const btn = document.querySelector('[data-action="circle-reply"]');
    if (btn) btn.classList.add('is-loading');
    call('commentSubmit', {
      comment_post_ID: openTopic.topic_id,
      comment: text,
      comment_parent: 0
    }).then(function (res) {
      if (btn) btn.classList.remove('is-loading');
      if (!res || !res.ok) {
        TG.toast((res && res.message) || '评论失败，请重试', 'warn');
        return;
      }
      input.value = '';
      TG.toast('评论已发布');
      loadComments(true);
      // 同步主列表评论数
      const idx = feed.list.findIndex(function (t) { return t.topic_id === openTopic.topic_id; });
      if (idx >= 0) {
        feed.list[idx].comment_count += 1;
      }
    }).catch(function () {
      if (btn) btn.classList.remove('is-loading');
      TG.toast('评论失败，请重试', 'warn');
    });
  }

  /** 详情层点赞。 */
  function voteDetail() {
    if (!openTopic) return;
    const wasOn = openTopic.vote_set;
    openTopic.vote_set = !wasOn;
    openTopic.vote = Math.max(0, openTopic.vote + (wasOn ? -1 : 1));
    renderTopicLayer();
    const idx = feed.list.findIndex(function (t) { return t.topic_id === openTopic.topic_id; });
    call('topicVote', { topic_id: openTopic.topic_id, index: idx >= 0 ? idx : 0 }).then(function (res) {
      if (!res || !res.ok) {
        openTopic.vote_set = wasOn;
        openTopic.vote = Math.max(0, openTopic.vote + (wasOn ? 1 : -1));
        renderTopicLayer();
      } else if (idx >= 0) {
        feed.list[idx].vote_set = openTopic.vote_set;
        feed.list[idx].vote = openTopic.vote;
        renderBody();
      }
    }).catch(function () {
      openTopic.vote_set = wasOn;
      openTopic.vote = Math.max(0, openTopic.vote + (wasOn ? 1 : -1));
      renderTopicLayer();
    });
  }

  /** 打开发布面板。 */
  function openPost() {
    const el = ui.layer('sheet');
    if (!el) return;
    el.innerHTML =
      '<div class="tg-layer__head">' +
      '<button class="tg-layer__close" data-action="close" data-layer="sheet" type="button">' + icon('i-close') + '</button>' +
      '<h2 class="tg-layer__title">发布动态</h2>' +
      '</div>' +
      '<div class="tg-layer__body">' +
      '<div class="tg-post__circle">' +
      '<span>发布到：' + esc(currentCircle ? (circles.find(function (c) { return c.id === currentCircle; }) || {}).name || '默认圈子' : '默认圈子') + '</span>' +
      '</div>' +
      '<textarea class="tg-post__title" id="postTitle" placeholder="标题（可选）" maxlength="80"></textarea>' +
      '<textarea class="tg-post__content" id="postContent" placeholder="说点什么…" maxlength="' + MAX_CONTENT + '"></textarea>' +
      '<div class="tg-post__foot">' +
      '<span class="tg-post__count" id="postCount">0/' + MAX_CONTENT + '</span>' +
      '<button class="tg-post__send" data-action="circle-submit-post" type="button">' + icon('i-send') + '<span>发布</span></button>' +
      '</div>' +
      '</div>';
    const content = document.getElementById('postContent');
    if (content) {
      content.addEventListener('input', function () {
        const c = document.getElementById('postCount');
        if (c) c.textContent = content.value.length + '/' + MAX_CONTENT;
      });
    }
    ui.stack.push('sheet');
  }

  /** 提交发布（insertCircleTopic）。 */
  function submitPost() {
    const title = (document.getElementById('postTitle') || {}).value || '';
    const content = (document.getElementById('postContent') || {}).value || '';
    if (!content.trim()) {
      TG.toast('动态内容不能为空', 'warn');
      return;
    }
    const btn = document.querySelector('[data-action="circle-submit-post"]');
    if (btn) btn.classList.add('is-loading');
    call('insertCircleTopic', {
      type: 'say',
      circle: currentCircle,
      title: title.trim(),
      content: content.trim()
    }).then(function (res) {
      if (btn) btn.classList.remove('is-loading');
      if (!res || !res.ok) {
        TG.toast((res && res.message) || '发布失败，请重试', 'warn');
        return;
      }
      TG.toast('发布成功');
      ui.stack.pop();
      loadFeed(true).then(renderBody);
    }).catch(function () {
      if (btn) btn.classList.remove('is-loading');
      TG.toast('发布失败，请重试', 'warn');
    });
  }

  /** 加入圈子（joinCircle）。 */
  function join(circleId) {
    return call('joinCircle', { circle_id: num(circleId) }).then(function (res) {
      if (!res || !res.ok) {
        TG.toast((res && res.message) || '加入失败，请重试', 'warn');
        return false;
      }
      TG.toast('已加入圈子');
      return true;
    }).catch(function () {
      TG.toast('加入失败，请重试', 'warn');
      return false;
    });
  }

  /* ==========================================================================
   * 事件委托
   * ========================================================================== */

  function bind() {
    ui.on('circle-pick', function (el) {
      pickCircle(el.getAttribute('data-circle'));
    });
    ui.on('circle-more', function () {
      loadMore();
    });
    ui.on('circle-post', function () {
      openPost();
    });
    ui.on('circle-open', function (el) {
      openTopicDetail(el.getAttribute('data-id'), num(el.getAttribute('data-index')));
    });
    ui.on('circle-vote', function (el) {
      vote(el.getAttribute('data-id'), num(el.getAttribute('data-index')));
    });
    ui.on('circle-vote-detail', function () {
      voteDetail();
    });
    ui.on('circle-reply', function () {
      submitReply();
    });
    ui.on('circle-comments-more', function () {
      loadComments(false);
    });
    // 评论错误态的「重新加载」：必须能自己自愈，不依赖用户去下拉刷新整页。
    ui.on('circle-comments-retry', function () {
      loadComments(true);
    });
    ui.on('circle-submit-post', function () {
      submitPost();
    });
    ui.on('circle-login', function () {
      if (TG.overlays && TG.overlays.auth && typeof TG.overlays.auth.open === 'function') {
        TG.overlays.auth.open({ reason: '登录后可浏览灵异圈' });
      }
    });
  }

  TG.circle = {
    mount: mount,
    update: update,
    openTopic: openTopicDetail,
    openPost: openPost,
    join: join,
    bind: bind
  };
})(window.TG = window.TG || {});
