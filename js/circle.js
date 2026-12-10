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
 *   getTopicCommentList  评论列表        {topicId, paged, orderBy}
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
  /** 评论列表状态。 */
  const comments = { list: [], paged: 0, pages: 1, locked: false };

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
  }

  /** 拉取评论（getTopicCommentList）。 */
  function loadComments(reset) {
    if (!openTopic || comments.locked) return Promise.resolve();
    comments.locked = true;
    if (reset) {
      comments.paged = 0;
      comments.list = [];
    }
    const paged = comments.paged + 1;
    return call('getTopicCommentList', {
      topicId: openTopic.topic_id,
      paged: paged,
      orderBy: 'new'
    }).then(function (res) {
      comments.locked = false;
      if (!res || !res.ok) return;
      const data = res.data || {};
      // 与 loadFeed 同理：代理可能已把站点 data 上抽一层，res.data 本身就是评论数组。
      const list = Array.isArray(res.data)
        ? res.data
        : (data.data || data.list || data.comments || []);
      const pages = num(data.pages) || 1;
      comments.paged = paged;
      comments.pages = pages;
      comments.list = comments.list.concat((Array.isArray(list) ? list : []).map(normalizeComment));
      renderComments();
    }).catch(function () {
      comments.locked = false;
    });
  }

  /** 归一评论项。 */
  function normalizeComment(c) {
    if (!c) return null;
    const a = c.author || c.user || {};
    return {
      id: num(c.comment_id || c.id),
      content: String(c.content || c.comment || c.text || ''),
      author: {
        name: String(a.name || a.nickname || a.display_name || '匿名'),
        avatar: a.avatar || a.user_avatar || a.avatar_url || ''
      },
      time: num(c.date || c.time || c.created),
      parent: num(c.comment_parent || 0)
    };
  }

  /** 渲染评论列表。 */
  function renderComments() {
    const box = document.getElementById('cComments');
    if (!box) return;
    if (!comments.list.length) {
      box.innerHTML = ui.empty({ icon: 'i-chat', title: '还没有评论', desc: '来抢沙发' });
      return;
    }
    const items = comments.list.map(function (c) {
      return '<div class="tg-comment">' +
        '<span class="tg-comment__avatar">' + ui.avatar(c.author.name, c.author.avatar, 'tg-avatar--32') + '</span>' +
        '<div class="tg-comment__body">' +
        '<div class="tg-comment__meta"><span>' + esc(c.author.name) + '</span><span>' + ago(c.time) + '</span></div>' +
        '<p class="tg-comment__text">' + esc(c.content) + '</p>' +
        '</div>' +
        '</div>';
    }).join('');
    let more = '';
    if (comments.paged < comments.pages) {
      more = '<button class="tg-circle-more" data-action="circle-comments-more" type="button">' + icon('i-refresh') + '加载更多评论</button>';
    }
    box.innerHTML = items + more;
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
