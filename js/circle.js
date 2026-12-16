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
 *   （发帖已统一到底栏第 4 格邮件式整页 js/compose.js，圈内不再保留发动态入口）
 *   TG.circle.join(circleId)          加入圈子
 *
 * 接口映射（endpoint 即 b2/v1 下的路径）：
 *   getCircleTopCats     圈子分类        {circle_id}
 *   getAllCircleData     圈子列表        {tag, paged}
 *   getTopicList         动态流          {paged, circle_id, type, order_by, role, file, author}
 *   getDataByTopicId     动态详情        {topic_id}（参数名是 topic_id，传 topicId 站点返回 []）
 *   postVote             普通动态点赞    {type:'up'|'down', post_id}→{up:增量,down:增量}
 *   topicVote            PK 投票类型专用  {topic_id, index}（index 是选项 0/1，不是点赞）
 *   getPostVote          点赞状态        {post_id}
 *   getTopicCommentList  评论列表        {topicId, paged, orderBy}（orderBy 仅 ASC|DESC）
 *   commentSubmit        提交评论        {comment_post_ID, comment, comment_parent}
 *   insertCircleTopic    发布动态        {type, circle, title, content}
 *   joinCircle           加入圈子        {circle_id}
 *   getCurrentUserCircleData  当前用户圈子数据 {}
 *
 * 读写语义：以上的「读」接口（getTopicList / getDataByTopicId / getTopicCommentList 等）
 * 站点均允许匿名访问（实测 2026-12-10 匿名 POST 全部 200），本地代理 Router.kt 的
 * ANON_ENDPOINTS 与 api.js 的 READ_ONLY_ENDPOINTS 必须与之一致，否则已登录用户
 * 在 App 进程重建（JWT 只在内存）后会被代理回 401，误显示「请先登录」。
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
   * 切回「灵异圈」时静默刷新的节流窗口（毫秒）。
   * 窗口内切 Tab 只重绘不清求，避免每次切 Tab 都打接口。
   */
  const FEED_REFRESH_MS = 60 * 1000;
  /** 评论一次进入自动拉完所有页（实测某动态 151 页），不留「只显示第一页」的缺口 */
  const AUTO_COMMENT_PAGES = 200;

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

  /** 圈子列表缓存：{id: {id, name, icon, desc, count, topic_count, user_count, tags}} */
  let circles = [];
  /** 站点真实总量：getAllCircleData 的圈子数 / topic_count 之和 / user_count 之和。 */
  const circleStats = { total: 0, topics: 0, users: 0 };
  /** 当前选中的圈子 id，0 表示全部/默认。 */
  let currentCircle = 0;
  /**
   * 动态流：list/paged/pages/locked/loaded
   * + at：上次**成功**加载的时刻（毫秒），用于切 Tab 时的静默刷新节流
   * + silent：静默刷新是否在途（避免并发）
   */
  const feed = {
    list: [], paged: 0, pages: 1, pageSize: 0, total: 0,
    locked: false, loaded: false, at: 0, silent: false
  };
  /**
   * 当前打开的动态详情。
   * 字段一律预先声明并带默认值：从「作者页 / 相关故事」等没有列表索引的入口进来时，
   * 详情层会先用占位对象渲染，再靠 getDataByTopicId 补全，
   * 期间绝不出现 undefined（否则渲染成「匿名」「(无正文)」「undefined 条评论」）。
   */
  let openTopic = null;
  /**
   * 评论列表状态。
   * locked 是「请求在途」标记；lockTopic 记录这次在途请求属于哪条动态（字符串键，
   * 因为站点存在 b2ad129437p1i0 这类非数字 topic_id）。
   * 用户快速关闭详情再打开另一条动态时必须靠 lockTopic 丢弃过期响应，
   * 否则上一条动态的响应会把 locked 占住，新详情永远停在骨架屏。
   * seq 是请求序号：提交评论后强制重拉第一页时用它废弃更早的在途响应，
   * 避免「提交成功但列表不刷新 / 被旧响应覆盖」。
   */
  const comments = { list: [], paged: 0, pages: 1, locked: false, lockTopic: '', error: '', seq: 0, autoLoading: false };
  /**
   * 消息评论定位状态（TODOS T02）：无目标时 tryAnchorComment 立即返回，零开销。
   * target 来自「认同 / 不认同评论」消息的 post_id（== 评论 id，非帖子 id）。
   */
  const anchorState = { done: false, target: 0, timer: null };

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

  /**
   * 数字文本（用于渲染层）：能解析就输出数字，解析不了给占位符。
   * 渲染层所有数值都必须走这里，杜绝 `undefined` / `NaN` 出现在页面上。
   * @param {*} v
   * @param {string} [placeholder] 无值时的文案，默认 '—'
   * @returns {string}
   */
  function numText(v, placeholder) {
    const n = U.num(v);
    return n === null ? String(placeholder === undefined ? '—' : placeholder) : String(n);
  }

  /**
   * 动态 ID 归一：保留站点原始值，纯数字才转 number。
   * 站点存在非数字 ID（实测动态流里就有 `b2ad129437p1i0`），
   * 旧实现无条件 num() 会把它变成 0，而 getTopicCommentList 收到 topicId=0
   * 时站点不报错、会返回**别的动态**的评论（串帖）。
   * @param {*} v 原始 ID（number / string）
   * @returns {number|string} 纯数字 → number；非数字 → 原样字符串；空值 → ''
   */
  function normalizeTopicId(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return isFinite(v) ? v : '';
    const s = String(v).trim();
    if (!s) return '';
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      // 超出安全整数范围时保留字符串，避免精度丢失把 ID 改写掉
      if (n <= Number.MAX_SAFE_INTEGER) return n;
    }
    return s;
  }

  /**
   * 动态 ID 的比较键：统一转字符串。
   * 数字 131334 与字符串 '131334' 必须视为同一条动态，
   * 否则「提交成功但列表不刷新」「请求被误判为过期响应丢弃」都会复现。
   * @param {*} v
   * @returns {string}
   */
  function topicKey(v) {
    return String(normalizeTopicId(v));
  }

  /**
   * 原始对象里是否带有任一候选字段（只看有没有传，不看值的真假）。
   * 详情接口可能不返回某些字段，此时必须保留列表页已有值，不能被 0 / 空串覆盖。
   * @param {Object} obj
   * @param {Array<string>} keys
   * @returns {boolean}
   */
  function hasAny(obj, keys) {
    if (!obj || typeof obj !== 'object') return false;
    for (let i = 0; i < keys.length; i += 1) {
      const v = obj[keys[i]];
      if (v !== undefined && v !== null && v !== '') return true;
    }
    return false;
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

  /* ---- 圈子作者 → 作者主页（preset 直渲染，不查 articles 索引）---- */
  /**
   * 生成作者页 preset key 并登记 {name,avatar}。
   * key 必须匹配 AUTHOR_RE = [\w-]+（ASCII）：优先用站点数字 id（c<id>）；
   * 评论作者无 id 时用基于 name 的稳定短 hash，绝不用中文名（会含 % 触发 404）。
   * @param {Object} a 圈子作者 {id,name,avatar}
   * @returns {string} ASCII key
   */
  let presetSeq = 0;
  const presetKeys = new Map();
  function authorPresetKey(a) {
    // 3.3.3：归一后的评论作者带 siteId（原 id 字段只对动态作者保留），
    // 这里读 siteId 作为 id 的同源别名，仍是同一条「站点数字 id → c<id>」规则，
    // 让带 id 的评论作者也能走双源核验；无 id/siteId 者仍落 name-hash 降级。
    const id = a && num(a.siteId || a.id || a.user_id);
    if (id > 0) {
      const key = 'c' + id;
      registerAuthorPreset(key, a);
      return key;
    }
    // 无 id：按 name 复用同一 key（同一作者多次出现保持幂等），再退化为序号。
    const name = String((a && a.name) || '匿名');
    let key = presetKeys.get(name);
    if (!key) {
      let h = 0;
      for (let i = 0; i < name.length; i += 1) {
        h = ((h << 5) - h + name.charCodeAt(i)) | 0;
      }
      presetSeq += 1;
      key = 'n' + presetSeq + '_' + Math.abs(h).toString(36);
      presetKeys.set(name, key);
    }
    registerAuthorPreset(key, a);
    return key;
  }

  /** 把 preset 登记到 overlays（缺失时静默跳过，不报错中断渲染）。 */
  function registerAuthorPreset(key, a) {
    if (!TG.overlays || !TG.overlays.author || typeof TG.overlays.author.registerPreset !== 'function') return;
    TG.overlays.author.registerPreset(key, {
      name: String((a && a.name) || '匿名'),
      avatar: String((a && (a.avatar || a.avatar_webp || a.user_avatar || a.avatar_url)) || ''),
      // 3.3.3：完整透传站点数字 id / 主页 link / 等级 / 认证，供作者主页双源核验。
      siteId: num(a && (a.siteId || a.id || a.user_id)),
      link: String((a && a.link) || ''),
      lv: String((a && a.lv) || ''),
      vip: String((a && a.vip) || ''),
      source: 'circle'
    });
  }

  /**
   * 作者头像（缺省用首字母占位），可点击打开作者主页。
   * 用 <button data-action="open-author" data-key> 包住 ui.avatar 的纯 span，
   * ui.js 的 closest('[data-action]') 会优先命中按钮自身，不会冒泡到父级 circle-open。
   * @param {Object} a 圈子作者
   * @param {string} [sizeCls]
   * @returns {string}
   */
  function authorAvatar(a, sizeCls) {
    if (!a) return '';
    const av = a.avatar || a.user_avatar || a.avatar_url || '';
    const name = a.name || '客';
    const key = authorPresetKey(a);
    // 内联重置 button 默认样式，避免为包裹层改 3 份 styles.css；外观与原 ui.avatar 一致。
    return '<button class="tg-author-ava" type="button" data-action="open-author" data-key="' + esc(key) +
      '" aria-label="查看 ' + esc(name) + ' 的主页" ' +
      'style="display:inline-flex;padding:0;margin:0;border:0;background:transparent;cursor:pointer;vertical-align:middle">' +
      ui.avatar(name, av, sizeCls || 'tg-avatar--32') + '</button>';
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
      // 站点真实计数（实测 25 个圈子 / topic_count 合计 398 / user_count 合计 613），
      // 不再用当前页条数冒充总量。
      circleStats.total = circles.length;
      circleStats.topics = circles.reduce(function (n, c) { return n + num(c.topic_count); }, 0);
      circleStats.users = circles.reduce(function (n, c) { return n + num(c.user_count); }, 0);
      return circles;
    }).catch(function () {
      return [];
    });
  }

  /** 归一圈子项。 */
  function normalizeCircle(c) {
    if (!c) return null;
    // 站点实测 getAllCircleData：{id, name, desc, icon, icon_webp, topic_count, user_count}。
    // icon_webp 是 icon 的同源别名；topic_count / user_count 是站点真实计数，
    // 旧实现只读 user_count 且没有独立字段，圈子条无法展示真实帖子数。
    return {
      id: num(c.id || c.circle_id),
      name: String(c.name || c.title || '未命名圈子'),
      icon: c.icon || c.icon_webp || c.cover || c.image || '',
      desc: String(c.desc || c.description || c.intro || ''),
      count: num(c.count || c.user_count || c.members),
      topic_count: num(c.topic_count || c.post_count || 0),
      user_count: num(c.user_count || c.members || 0),
      // 站点圈级 type='lv' 表示权限圈；仅用于标识/提示，真正的可见性以帖子级 allow_read 为准。
      type: String(c.type || ''),
      restricted: c.type === 'lv',
      // 用于「尚未进入权限圈」的提示判断；字段缺失时按「已在圈内」处理，不误伤。
      in_circle: c.in_circle !== false && c.is_member !== false,
      is_circle_admin: !!(c.is_circle_admin || c.is_admin),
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

  /**
   * 拉取动态流（getTopicList）。
   * @param {boolean} reset true = 从第一页重新拉
   * @param {{silent?:boolean}} [opts] silent=true 静默刷新：
   *   不清空现有列表、不显示骨架、失败也不覆盖已有内容（切 Tab 后台刷新专用）
   * @returns {Promise<boolean>} 静默模式下返回「列表是否真的变了」（需要重绘）；
   *   其它模式返回值无意义（调用方只当 then 的触发信号用）
   */
  function loadFeed(reset, opts) {
    const silent = !!(opts && opts.silent);
    if (feed.locked) return Promise.resolve(false);
    feed.locked = true;
    if (reset && !silent) {
      feed.paged = 0;
      feed.list = [];
      feed.loaded = false;
    }
    // 静默刷新永远只拉第一页（拿最新一批，不打乱「加载更多」的起点）
    const paged = silent ? 1 : feed.paged + 1;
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
        // 静默刷新失败：保持现有列表不动（不显示错误态，不清空），等下次再试
        if (!silent) feed.loaded = true;
        return false;
      }
      const data = res.data || {};
      // 代理 normalizeCallResult 会把站点 {pages, data:[topic...]} 的 data 上抽一层，
      // 因此 res.data 可能本身就是帖子数组（pages 随之丢失）。两种层级都要兼容，
      // 否则 loadFeed 会拿到空数组，用户体感就是「灵异圈动态流抓不到」。
      // 修复：本地代理（server.py / Router.kt）现在把 getTopicList 的 pages 包回 data，
      // 这里优先读 data.pages；读不到再兼容信封上的 res.pages 与旧 mock 的数组形状。
      const list = Array.isArray(res.data)
        ? res.data
        : (data.data || data.list || []);
      const listLen = Array.isArray(list) ? list.length : 0;
      // 真机「只加载 11 条」根因：站点 getTopicList 回 {pages:50,data:[11条]}，
      // 旧版本地代理统一解包 data 时把 pages 丢掉，前端 num(pages)||1 恒为 1，
      // 「加载更多」因此永远不出现。代理侧已修，但前端不能再依赖代理版本：
      // pages 缺失时按「满页即可能还有下一页」继续提供分页入口，
      // 直到某页不满 / 空页 / 全是重复帖子为止。
      const sitePages = num(data.pages) || num(res.pages) || 0;
      const pageSize = listLen || feed.pageSize || 11;
      const items = (Array.isArray(list) ? list : []).map(normalizeTopic).filter(Boolean);
      // 跨页去重：站点偶发重复回同一页时，不能无限显示「加载更多」。
      const known = {};
      // 静默刷新只拉第一页，目的就是替换旧列表，不能拿旧列表当去重基准。
      if (!silent) feed.list.forEach(function (t) { known[topicKey(t.topic_id)] = true; });
      const fresh = items.filter(function (t) {
        const key = topicKey(t.topic_id);
        if (known[key]) return false;
        known[key] = true;
        return true;
      });
      const hasMore = sitePages > 0
        ? (paged < sitePages && fresh.length > 0)
        : (fresh.length >= pageSize);
      // 渲染层统一用 feed.paged < feed.pages 判断；pages 未知时用「至少还有一页」表达。
      const pages = hasMore ? (sitePages > 0 ? sitePages : paged + 1) : paged;
      // 站点 getTopicList 只回 pages，不回 total；总量用 pages × 每页条数还原。
      // 圈子接口另有 topic_count 合计，作为 pages 缺失时的兜底。
      const total = num(data.total) || num(res.total) ||
        (sitePages > 1 ? sitePages * pageSize : 0) || circleStats.topics;
      if (silent) {
        const beforeKey = feed.list.length ? topicKey(feed.list[0].topic_id) : '';
        const afterKey = items.length ? topicKey(items[0].topic_id) : '';
        feed.loaded = true;
        feed.at = Date.now();
        // 首条没变 = 没有新内容：保留原来的列表与分页游标，省一次 DOM 重建
        if (afterKey === beforeKey) return false;
        // 有新内容：整体换成新的第一页，paged 重置为 1，丢弃比当前更旧的后续页，
        // 「加载更多」会从第 2 页重新往下翻。
        feed.list = items;
        feed.paged = 1;
        feed.pages = pages;
        feed.pageSize = pageSize;
        feed.total = total;
        return true;
      }
      feed.paged = paged;
      feed.pages = pages;
      feed.pageSize = pageSize;
      feed.total = total;
      feed.list = feed.list.concat(fresh);
      feed.loaded = true;
      feed.at = Date.now();
      return true;
    }).catch(function () {
      feed.locked = false;
      if (!silent) feed.loaded = true;
      return false;
    });
  }

  /** 当前是否有浮层（详情/发帖/sheet 等）打开。 */
  function layerOpen() {
    const list = TG.state.get('overlay');
    return Array.isArray(list) && list.length > 0;
  }

  /**
   * 切回「灵异圈」时的后台静默刷新。
   *
   * 真机问题：App 后台常驻几天后再切回 Tab，update() 只 renderBody() 重绘内存里的旧列表，
   * 于是动态流永远停在几天前（站点接口其实是新鲜的）。
   * 这里在 60 秒节流窗口外后台拉第一页：调用方先重绘现有列表（不白屏），
   * 拿到新数据后**只在首条变化时**才重绘；浮层打开时连重绘都跳过，绝不打断用户。
   * @returns {Promise<boolean>} 是否真的重绘了列表
   */
  function refreshFeedSilently() {
    if (!feed.loaded) return Promise.resolve(false);
    if (feed.locked || feed.silent) return Promise.resolve(false);
    // 距上次成功加载 < 60 秒：只重绘，不请求
    if (feed.at && Date.now() - feed.at < FEED_REFRESH_MS) return Promise.resolve(false);
    feed.silent = true;
    return loadFeed(true, { silent: true }).then(function (changed) {
      feed.silent = false;
      if (!changed) return false;
      // 详情层/发帖层打开时不重建底层列表：数据已更新，等下次 renderBody 自然带出
      if (layerOpen()) return false;
      renderBody();
      return true;
    }).catch(function () {
      feed.silent = false;
      return false;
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
      // 站点实测 attachment.image = [{small_thumb, big_thumb, link, current, ...}]，
      // 全部是真实 CDN URL；旧映射漏了 link/current，某些改版字段下会丢图。
      return im.url || im.src || im.big_thumb || im.big_thumb_webp ||
        im.link || im.current || im.small_thumb || im.thumb || im.file || '';
    }).filter(Boolean);
    // 封面配图：帖子原图优先；站点很多动态没有原图，但每条都带 circle.icon
    // （实测 t.circle.icon 为真实 CDN 图），用它兜底，卡片不再是大片灰块。
    const circleIcon = circle.icon || circle.icon_webp || '';
    const cover = String(t.cover || t.cover_url || t.image || '') ||
      (images[0] || '') || circleIcon || String(a.cover || a.cover_webp || '');
    // 文件附件：站点实测 attachment.file = [{id, name, ext, size, link:false}]。
    // link 常为 false（没有直链），只展示真实文件名/类型/大小，绝不伪造下载地址。
    const attach = t.attachment || {};
    const rawFiles = t.files || attach.file || attach.files || [];
    const files = (Array.isArray(rawFiles) ? rawFiles : []).map(function (f) {
      if (!f || typeof f !== 'object') return null;
      return {
        id: num(f.id || f.attachment_id),
        name: String(f.name || f.title || ''),
        ext: String(f.ext || f.extension || ''),
        size: String(f.size || f.filesize_human || ''),
        url: typeof f.link === 'string' ? f.link : (f.url || '')
      };
    }).filter(function (f) { return f && (f.name || f.url); });
    // 视频附件：站点实测 attachment.video = [{link, poster, mime_type, filesize, id}]。
    const rawVideos = t.videos || attach.video || attach.videos || [];
    const videos = (Array.isArray(rawVideos) ? rawVideos : []).map(function (v) {
      if (!v || typeof v !== 'object') return null;
      return {
        id: num(v.id || v.attachment_id),
        url: String(v.link || v.url || ''),
        poster: String(v.poster || v.thumb || ''),
        mime: String(v.mime_type || ''),
        size: num(v.filesize)
      };
    }).filter(function (v) { return v && v.url; });
    return {
      // 保留站点原始 ID：纯数字转 number，非数字（如 b2ad129437p1i0）原样保留字符串，
      // 绝不能再经 num() 变成 0 —— 那会让详情页/评论接口串到别的动态上。
      topic_id: normalizeTopicId(t.topic_id !== undefined ? t.topic_id : t.id),
      title: String(t.title || ''),
      content: String(t.content || t.text || ''),
      type: t.type || (t.data && t.data.type) || 'say',
      author: {
        id: num(a.id || a.user_id),
        name: String(a.name || a.nickname || a.display_name || '匿名'),
        // 站点实测 author = {avatar, avatar_webp, ...}；webp 是同源别名，必须一起认。
        avatar: a.avatar || a.avatar_webp || a.user_avatar || a.avatar_url || '',
        // 3.3.3 作者主页增强：站点 payload 本就带数字 id/link/lv/vip，仅透传不再丢弃。
        // 原 id/name/avatar 的计算与取值完全不变，老调用零影响。
        siteId: num(a.id || a.user_id),
        link: String(a.link || ''),
        lv: String(a.lv || ''),
        vip: String(a.vip || '')
      },
      time: time,
      vote: num(t.vote || t.vote_count || t.likes || metaVote.up || 0),
      vote_set: !!(t.isset_up || t.vote_set || t.is_up || metaVote.isset_up),
      comment_count: num(t.comment_count || t.comments || meta.comment || 0),
      circle_id: num(circle.id || t.circle_id || 0),
      circle_name: String(t.circle_name || t.circle_title || circle.name || ''),
      circle_icon: circleIcon,
      cover: cover,
      images: images,
      files: files,
      videos: videos,
      // 帖子级权限：站点真实字段是 allow_read={allow:false,type:'current_circle_read'}。
      // 缺省 / 字段缺失一律放行，绝不能因改版漏字段把公开帖误判成私密帖。
      allowRead: !(t.allow_read && t.allow_read.allow === false),
      // 权限上下文原样保留，供后续接口（如评论）使用，不参与本地判定。
      role: String(t.role || (t.data && t.data.role) || '')
    };
  }

  /**
   * 按当前用户数字 id 拉取「近期圈子动态」（站点 getTopicList 的 author 参数）。
   * 站点是否真正实现 author 过滤未在本仓库验证，因此拉回后一律按 author.id 本地二次过滤，
   * 即便站点忽略 author 参数也不会把别人的帖子显示成「我发的」。
   * 不承诺全量历史：分页有上限（默认最多 3 页），coverage 诚实标记。
   * @param {number} userId 站点数字用户 id（session.user.id / user_id / 数字型 user_code）
   * @param {{paged?:number, maxPages?:number}} [opts] 默认 paged=1, maxPages=3
   * @returns {Promise<{rows:Array, coverage:'partial'|'full', error:string}>} 永不 reject
   */
  function listMyTopics(userId, opts) {
    const uid = num(userId);
    if (!uid || uid <= 0) {
      // uid 非数字一律视为「无法对齐」：不拉网络源、不按昵称猜
      return Promise.resolve({ rows: [], coverage: 'partial', error: '无法定位当前用户 id' });
    }
    const o = opts || {};
    const startPage = Math.max(1, Math.floor(num(o.paged) || 1));
    const maxPages = Math.max(1, Math.min(10, Math.floor(num(o.maxPages) || 3)));
    const rows = [];
    const seen = Object.create(null);
    let pages = 0;
    let failed = false;

    /** 拉取单页：请求体严格沿用 loadFeed 已验证形状，不传 order_by（站点 403）。 */
    function pull(paged) {
      return call('getTopicList', {
        paged: paged,
        circle_id: 0,
        type: 'all',
        role: 'all',
        file: 'all',
        status: '',
        author: uid
      }).then(function (res) {
        if (!res || !res.ok) {
          failed = true;
          return;
        }
        const data = res.data || {};
        const sitePages = num(data.pages) || num(res.pages) || 0;
        if (sitePages > pages) pages = sitePages;
        // 响应三种形状：res.data 为数组 / res.data.data / res.data.list
        const list = Array.isArray(res.data) ? res.data : (data.data || data.list || []);
        (Array.isArray(list) ? list : []).forEach(function (raw) {
          const topic = normalizeTopic(raw);
          if (!topic) return;
          // 本地二次过滤（正确性底线）：author.id 必须与 uid 为同一站点数字 id
          if (num(topic.author.id) !== uid) return;
          const key = topicKey(topic.topic_id);
          if (!key || key === '0' || seen[key]) return;
          seen[key] = true;
          rows.push(topic);
        });
      }).catch(function () {
        failed = true;
      });
    }

    /** 逐页拉取：站点声明的页数已拉完即停，否则最多 maxPages 页。 */
    function step(paged) {
      if (paged > maxPages) return Promise.resolve();
      return pull(paged).then(function () {
        if (failed) return;
        if (pages > 0 && paged >= pages) return;
        return step(paged + 1);
      });
    }

    return step(startPage).then(function () {
      const coverage = (pages > 0 && pages <= maxPages) ? 'full' : 'partial';
      return {
        rows: rows,
        coverage: coverage,
        error: failed ? (rows.length ? '部分圈子动态暂时无法获取' : '圈子动态暂时无法获取') : ''
      };
    });
  }

  /**
   * 帖子级可见性判定。
   * 同一圈里会混有公开帖与私密帖，必须逐帖过滤，不能按圈级 type 整圈拦。
   * @param {Object} t normalizeTopic 归一后的动态
   * @returns {boolean} 是否允许展示正文
   */
  function canReadCircleTopic(t) {
    return !t || t.allowRead !== false;
  }

  /** 附件区（图片 / 视频 / 文件）：信息流与详情层共用，保证两处口径一致。 */
  function attachmentsHTML(t) {
    const out = [];
    if (t.images && t.images.length) {
      const srcs = t.images.slice(0, 6).map(function (s) {
        return s ? '<img class="tg-topic__img" src="' + esc(s) + '" alt="" loading="lazy">' : '';
      }).join('');
      if (srcs) out.push('<div class="tg-topic__imgs">' + srcs + '</div>');
    }
    if (t.videos && t.videos.length) {
      out.push('<div class="tg-topic__videos">' + t.videos.map(function (v) {
        const cover = v.poster
          ? '<img src="' + esc(v.poster) + '" alt="" loading="lazy">'
          : '<span class="tg-topic__video-ph">' + icon('i-play') + '</span>';
        return '<span class="tg-topic__video" data-action="circle-file" data-name="' + esc('视频附件') + '">' +
          cover + '<span class="tg-topic__video-badge">视频' + (v.size ? ' · ' + fileSize(v.size) : '') + '</span>' +
          '</span>';
      }).join('') + '</div>');
    }
    if (t.files && t.files.length) {
      out.push('<div class="tg-topic__files">' + t.files.map(function (f) {
        const label = f.name + (f.ext ? ' · ' + f.ext.toUpperCase() : '') + (f.size ? ' · ' + f.size : '');
        return '<span class="tg-topic__file" data-action="circle-file" data-name="' + esc(f.name) + '">' +
          icon('i-link') + '<span>' + esc(label) + '</span></span>';
      }).join('') + '</div>');
    }
    return out.join('');
  }

  function fileSize(bytes) {
    const n = num(bytes);
    if (!n) return '';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  /** 动态卡片 HTML。 */
  function topicHTML(t, index) {
    const attachments = attachmentsHTML(t);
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
      title + body + attachments +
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

  /* ==========================================================================
   * v4 FB 信息流：灰底画布 + 单列 8px 白卡 + 3:2 媒体 + 全局封面 URL 去重
   * ========================================================================== */

  /** 三段切换：foryou / circle / hot */
  let fbSeg = 'foryou';
  /** 圈子动态收藏是本机状态（站点没有对应写接口），不冒充站点同步 */
  const topicBookmarks = {};
  try {
    (TG.store.get('circle_bookmarks', []) || []).forEach(function (id) { topicBookmarks[String(id)] = true; });
  } catch (err) { /* noop */ }

  function saveTopicBookmarks() {
    try {
      TG.store.set('circle_bookmarks', Object.keys(topicBookmarks));
    } catch (err) { /* noop */ }
  }

  /** 三段共用同一去重器：先看 topic_id，再看封面 URL；无图动态按 topic_id 保留。 */
  function fbPool() {
    const seenImg = {};
    const seenTopic = {};
    let pool = feed.list.map(function (t, i) { return { t: t, i: i }; });
    if (fbSeg === 'circle') {
      pool = pool.filter(function (x) { return num(x.t.circle_id) > 0; });
    } else if (fbSeg === 'hot') {
      pool = pool.slice().sort(function (a, b) {
        return (b.t.vote + b.t.comment_count) - (a.t.vote + a.t.comment_count);
      });
    }
    // 逐帖过滤私密帖：圈级 type 不能代表单条动态的可见性。
    pool = pool.filter(function (x) { return canReadCircleTopic(x.t); });
    const out = [];
    pool.forEach(function (x) {
      const key = String(topicKey(x.t.topic_id));
      const img = (x.t.images && x.t.images[0]) || '';
      if (seenTopic[key]) return;
      if (img && seenImg[img]) return;
      if (img) seenImg[img] = true;
      seenTopic[key] = true;
      out.push(x);
    });
    return out;
  }

  function fbCardHTML(x) {
    const t = x.t;
    const id = String(t.topic_id);
    const idx = String(x.i);
    // 有帖子原图用原图；没有则用站点 circle.icon 兜底（normalizeTopic 已归一到 cover）。
    const img = (t.images && t.images[0]) || t.cover || '';
    const ch = esc(String(t.title || t.content || '?').slice(0, 1));
    const media = img
      ? '<div class="fb-media" data-action="circle-open" data-id="' + esc(id) + '" data-index="' + idx + '">' +
          '<img class="fb-card-img" src="' + esc(img) + '" alt="" loading="lazy"></div>'
      : '<div class="fb-media noimg" data-action="circle-open" data-id="' + esc(id) + '" data-index="' + idx + '">' + ch + '</div>';
    const who = (t.author && t.author.name) ? t.author.name : '未知作者';
    const avatarUrl = (t.author && t.author.avatar) || '';
    // 有真实头像必须显示图片；站点没给头像才降级成首字占位。
    const avatarHTML = avatarUrl
      ? '<img class="fb-ava-img" src="' + esc(avatarUrl) + '" alt="' + esc(who) + '" loading="lazy">'
      : esc(who.slice(0, 1));
    // 头像可点击打开作者主页：登记 preset 并以数字 id 作 key（ASCII，符合 AUTHOR_RE）。
    const authorKey = authorPresetKey(t.author);
    const meta = (t.circle_name ? esc(t.circle_name) + ' · ' : '') + ago(t.time);
    const bm = !!topicBookmarks[id];
    return '<article class="fb-card" data-id="' + esc(id) + '">' +
      '<div class="fb-card-head"><button class="fb-ava" type="button" data-action="open-author" data-key="' + esc(authorKey) +
        '" aria-label="查看 ' + esc(who) + ' 的主页" style="padding:0;border:0;cursor:pointer;font-family:inherit">' + avatarHTML + '</button>' +
        '<div class="fb-meta"><b>' + esc(who) + '</b><span>' + meta + '</span></div>' +
        '<button class="iconbtn" data-action="circle-open" data-id="' + esc(id) + '" data-index="' + idx + '" aria-label="查看详情">' +
          icon('i-more') + '</button></div>' +
      '<button class="fb-card-title" data-action="circle-open" data-id="' + esc(id) + '" data-index="' + idx + '">' +
        esc(t.title || '（无标题）') + '</button>' +
      (t.content ? '<p class="fb-card-excerpt">' + esc(t.content.slice(0, 80)) + (t.content.length > 80 ? '…' : '') + '</p>' : '') +
      media +
      attachmentsHTML(t) +
      '<div class="fb-card-actions">' +
        '<button data-action="circle-vote" data-id="' + esc(id) + '" data-index="' + idx + '"' + (t.vote_set ? ' class="on"' : '') + '>' +
          icon('i-like') + '<span>' + (t.vote ? numText(t.vote) : '赞') + '</span></button>' +
        '<button data-action="circle-open" data-id="' + esc(id) + '" data-index="' + idx + '">' +
          icon('i-chat') + '<span>' + (t.comment_count ? numText(t.comment_count) + ' 条评论' : '评论') + '</span></button>' +
        '<button data-action="circle-bookmark" data-id="' + esc(id) + '"' + (bm ? ' class="on"' : '') + '>' +
          icon('i-bookmark') + '<span>' + (bm ? '已收藏' : '收藏') + '</span></button>' +
      '</div></article>';
  }

  /**
   * 站点真实总量条。
   * 帖子总数 = getTopicList.pages × 每页条数（本地代理已把 pages 包回 data），
   * 圈子数 / 圈子帖子数 = getAllCircleData 的 list.length 与 topic_count 之和。
   * 绝不用「当前页只有 11 条」冒充总量。
   */
  /** 是否还能继续翻页（顶部与底部入口共用同一判断）。 */
  function feedHasMore() {
    return !!(feed.loaded && feed.list.length && feed.paged < feed.pages);
  }

  function feedStatsHTML() {
    const topicTotal = num(feed.total) ||
      (num(feed.pages) > 1 ? num(feed.pages) * (num(feed.pageSize) || 11) : num(circleStats.topics));
    const loaded = feed.list.length;
    // 11 条一页，底部的「加载更多」要滚很久才看得到；总量条里同时给一个入口，
    // 用户一眼就能继续翻页，不再以为「只加载了 11 条」。
    const more = feedHasMore()
      ? '<button class="fb-stats__more" data-action="circle-more" type="button">继续加载 +' +
        numText(num(feed.pageSize) || 11) + '</button>'
      : '';
    return '<div class="fb-stats">' +
      '<span><b>' + numText(topicTotal, '0') + '</b> 条帖子</span>' +
      '<span><b>' + numText(circleStats.total || circles.length, '0') + '</b> 个圈子</span>' +
      '<span>已加载 ' + numText(loaded, '0') + ' 条</span>' +
      more +
      '</div>';
  }

  /** 圈子条：站点真实 icon 作为封面图，旁附 topic_count。 */
  function feedCirclesHTML() {
    if (!circles.length) return '';
    // 必须渲染全部圈子：站点实测 25 个（6 个分组），旧实现 slice(0, 12)
    // 只显示前 12 个，用户体感就是「圈子太少、没接全」。容器 .fb-circles 是
    // overflow-x:auto 横向滚动，全部渲染不会撑破布局，可左右滑动查看。
    const items = circles.map(function (c) {
      const pic = c.icon
        ? '<img src="' + esc(c.icon) + '" alt="" loading="lazy">'
        : '<span>' + esc(c.name.slice(0, 1)) + '</span>';
      // 权限圈加锁标记，但仍可点击：圈内可能混有公开帖，靠帖子级 allow_read 逐条过滤。
      const lock = c.restricted
        ? '<svg class="fb-circle-chip__lock" viewBox="0 0 24 24" aria-hidden="true">' +
          '<path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm0 2a3 3 0 0 1 3 3v3H9V7a3 3 0 0 1 3-3z" fill="currentColor"/></svg>权限圈'
        : '';
      return '<button class="fb-circle-chip' + (c.id === currentCircle ? ' is-active' : '') +
        (c.restricted ? ' is-restricted' : '') +
        '" data-action="circle-pick" data-circle="' + c.id + '" type="button">' +
        '<i class="fb-circle-chip__pic">' + pic + '</i>' +
        '<span class="fb-circle-chip__name">' + esc(c.name) + '</span>' +
        (lock ? '<span class="fb-circle-chip__tag">' + lock + '</span>' : '') +
        '<small>' + numText(c.topic_count) + '</small></button>';
    }).join('');
    return '<div class="fb-circles">' + items + '</div>';
  }

  /** 动态流区域 HTML。 */
  function feedHTML() {
    if (!feed.loaded && !feed.list.length) {
      return ui.skeleton('topic');
    }
    const pool = fbPool();
    // 有私密帖被过滤时，统计条数以「实际可见」为准，不再拿站点原始 total 冒充可见量。
    const shownTotal = pool.length < feed.list.length
      ? pool.length
      : (num(feed.total) || circleStats.topics || pool.length);
    if (!pool.length) {
      return feedStatsHTML() + feedCirclesHTML() +
        '<button class="fb-search" data-action="open-search" type="button">' +
        icon('i-search') + '<span>搜索故事与话题</span></button>' +
        fbTabsHTML() +
        ui.empty({ icon: 'i-chat', title: '这里还没有动态', desc: '换个分段或搜索试试' });
    }
    let more = '';
    if (feedHasMore()) {
      more = '<button class="tg-circle-more" data-action="circle-more" type="button">' +
        icon('i-refresh') + '加载更多' + '</button>';
    } else {
      more = '<div class="fb-end">共 ' + numText(shownTotal) +
        ' 条帖子 · ' + numText(circleStats.total || circles.length) + ' 个圈子 · 内容来自 talkghost.com</div>';
    }
    return feedStatsHTML() + feedCirclesHTML() +
      '<button class="fb-search" data-action="open-search" type="button">' +
      icon('i-search') + '<span>搜索故事与话题</span></button>' +
      fbTabsHTML() +
      '<div class="fb-feed" id="circleFeed">' + pool.map(fbCardHTML).join('') + more + '</div>';
  }

  function fbTabsHTML() {
    const tabs = [['foryou', '为你推荐'], ['circle', '灵异圈'], ['hot', '热门']];
    return '<div class="fb-tabs">' + tabs.map(function (x) {
      return '<button data-action="circle-seg" data-seg="' + x[0] + '"' +
        (fbSeg === x[0] ? ' class="on"' : '') + ' type="button">' + x[1] + '</button>';
    }).join('') + '</div>';
  }

  /* ==========================================================================
   * 渲染
   * ========================================================================== */

  /** 挂载圈子 Tab 屏幕。 */
  function mount(root) {
    if (!root) return;
    root.innerHTML =
      '<div class="tg-circle">' +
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

  /** v4：旧的圈子切换条已移除，圈子筛选由信息流三段承担。 */
  function renderBar() {
    return;
  }

  function renderBody() {
    const body = document.getElementById('circleBody');
    if (body) body.innerHTML = feedHTML();
  }

  /**
   * 刷新（切回 Tab / 登录态到达时调用）。
   *
   * 关键：已加载过时不能只重绘内存里的旧列表 —— App 后台常驻几天后切回 Tab，
   * 动态流就会「停在几天前」。这里先立刻重绘现有列表（不白屏），
   * 再按 60 秒节流后台静默刷新第一页。
   */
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
    // 浮层（详情/发帖）打开时不要重建底层列表：视觉上看不到，却会冲掉滚动位置
    if (!layerOpen()) renderBody();
    refreshFeedSilently();
  }

  /* ==========================================================================
   * 交互
   * ========================================================================== */

  /** 选择圈子。 */
  function pickCircle(id) {
    currentCircle = num(id);
    const c = circles.find(function (x) { return x.id === currentCircle; });
    if (c && c.restricted && !c.in_circle && !c.is_circle_admin) {
      // 只提示、不硬拦：权限圈里也可能有公开帖，进圈后由 allow_read 逐帖过滤。
      TG.toast('这是权限圈子，你还没有进入权限', 'warn');
    }
    renderBar();
    loadFeed(true).then(renderBody);
  }

  /** 加载更多。 */
  function loadMore() {
    if (feed.locked || !feedHasMore()) return;
    loadFeed(false).then(renderBody);
  }

  /**
   * 调站点普通动态点赞（postVote）。
   *
   * 站点主题（circle.js / circle.html）里普通动态的绑定是：
   *   `@click="postVote(ti,'up',item.topic_id)"` / `postVote(ti,'down',...)`
   * 主题实现：`$http.post(b2_rest_url+'postVote', 'type='+type+'&post_id='+topic_id)`
   *   → endpoint = postVote，参数 {type, post_id}，返回 {up: 增量, down: 增量}。
   * 而 `topicVote(ti,0/1)` 是 **PK 投票类型专用**（index 是选项下标）。
   * 旧实现调的是 topicVote({topic_id, index})：接口名、参数名、语义三处全错，
   * 站点根本没有记录这次点赞，前端只能回滚并弹「点赞失败」。
   * @param {number|string} topicId 站点原始 topic_id
   * @returns {Promise<Object>} api.js envelope
   */
  function postVoteUp(topicId) {
    return call('postVote', { type: 'up', post_id: topicId });
  }

  /**
   * 从 postVote 回包里取「站点认可的增量」。
   * 回包是增量语义：up=1 点赞成功 / up=-1 取消点赞 / up=0 无变化或被限流。
   * 回包不是对象（例如站点直接回裸 false）说明操作没被接受，按失败处理。
   * @param {Object} res api.js envelope
   * @returns {number|null} 增量；无法判定返回 null
   */
  function voteDelta(res) {
    if (!res || !res.ok) return null;
    const data = res.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const up = U.num(data.up);
    return up === null ? null : up;
  }

  /**
   * 点赞（乐观更新 + 站点增量校正）。
   * @param {number|string} topicId 站点原始 topic_id
   * @param {number} index feed.list 下标
   */
  function vote(topicId, index) {
    const t = feed.list[index];
    if (!t) return;
    const wasOn = t.vote_set;
    const wasVote = num(t.vote);
    // 乐观：先翻一次，等回包再用站点增量校正（站点才是真源）
    t.vote_set = !wasOn;
    t.vote = Math.max(0, wasVote + (wasOn ? -1 : 1));
    renderBody();
    const target = t.topic_id !== undefined && t.topic_id !== '' ? t.topic_id : topicId;
    postVoteUp(target).then(function (res) {
      const delta = voteDelta(res);
      if (delta === null) {
        // 回滚到点击前状态
        t.vote_set = wasOn;
        t.vote = wasVote;
        renderBody();
        TG.toast((res && res.message) || '点赞失败，请重试', 'warn');
        return;
      }
      t.vote = Math.max(0, wasVote + delta);
      t.vote_set = delta > 0;
      renderBody();
      // 详情层正开着同一条动态时一并同步，避免两处数字不一致
      if (openTopic && topicKey(openTopic.topic_id) === topicKey(target)) {
        openTopic.vote = t.vote;
        openTopic.vote_set = t.vote_set;
        renderTopicLayer();
      }
    }).catch(function () {
      t.vote_set = wasOn;
      t.vote = wasVote;
      renderBody();
      TG.toast('点赞失败，请重试', 'warn');
    });
  }

  /**
   * 新建一个「空壳」详情对象。
   * 所有字段都带默认值，详情接口回来之前也能安全渲染（不会出现 undefined）。
   * @param {number|string} id 归一后的 topic_id
   * @returns {Object}
   */
  function createOpenTopic(id) {
    return {
      topic_id: id,
      title: '',
      content: '',
      type: 'say',
      author: null,
      time: 0,
      vote: 0,
      vote_set: false,
      comment_count: 0,
      circle_name: '',
      /** 帖子级权限：默认放行；详情接口明确 allow_read.allow=false 时置 false。 */
      allowRead: true,
      role: '',
      /** 详情正文是否已就绪（列表页带过来的数据也算就绪）。 */
      detail_loaded: false,
      /** 详情降级文案（拉取失败时给用户一句人话，而不是空白）。 */
      detail_error: ''
    };
  }

  /**
   * 用列表卡片数据填充详情对象（仅在卡片确实是同一条动态时才调用）。
   * @param {Object} card normalizeTopic 归一后的卡片
   * @param {number|string} id 归一后的 topic_id
   * @returns {Object}
   */
  function topicFromCard(card, id) {
    const t = createOpenTopic(id);
    t.title = String(card.title || '');
    t.content = String(card.content || '');
    t.type = card.type || 'say';
    t.author = card.author || null;
    t.time = num(card.time);
    t.vote = num(card.vote);
    t.vote_set = !!card.vote_set;
    t.comment_count = num(card.comment_count);
    t.circle_name = String(card.circle_name || '');
    t.allowRead = card.allowRead !== false;
    t.role = String(card.role || '');
    // 附件必须随卡片带进详情：详情接口经常不回附件，漏带就会出现「列表有、详情没有」
    if (card.images && card.images.length) t.images = card.images.slice();
    if (card.files && card.files.length) t.files = card.files.slice();
    if (card.videos && card.videos.length) t.videos = card.videos.slice();
    t.detail_loaded = true;
    return t;
  }

  /**
   * 打开动态详情 + 评论。
   * 关键点：
   *   1. 传入的 topicId 原样保留（非数字 ID 绝不 num() 成 0）；
   *   2. 只有 data-index 对应的卡片确实是同一条动态时才复用它的数据，否则用空壳，
   *      避免「从作者页 / 相关故事打开」时索引失效读到别的动态（串帖）；
   *   3. 立即渲染详情层占位，再拉 getDataByTopicId 补全正文/作者/点赞数，最后拉评论。
   * @param {number|string} rawId 站点原始 topic_id
   * @param {number|string} [index] 动态流里的下标（可能不存在）
   * @param {number|string} [targetCommentId] 可选评论 id（仅消息定位入口传；帖子 id 绝不传这里）
   */
  function openTopicDetail(rawId, index, targetCommentId) {
    const id = normalizeTopicId(rawId);
    if (topicKey(id) === '' || topicKey(id) === '0') {
      // 没有有效 ID 就不要打开一个空白详情层
      TG.toast('这条动态已失效，请刷新后重试', 'warn');
      return;
    }
    const idx = U.num(index);
    const card = (idx !== null && idx >= 0 && idx % 1 === 0) ? feed.list[idx] : null;
    // 索引可能指向别的动态（列表已翻页/刷新）：必须比对 ID，绝不盲信下标
    let same = card && topicKey(card.topic_id) === topicKey(id) ? card : null;
    // 没有 index 时仍按 ID 在当前流里找一次（作者页等入口），但只比对 ID，
    // 绝不按位置盲取，避免串帖；找到后附件才能一起带进详情。
    if (!same) {
      for (let i = 0; i < feed.list.length; i += 1) {
        if (topicKey(feed.list[i].topic_id) === topicKey(id)) {
          same = feed.list[i];
          break;
        }
      }
    }
    openTopic = same ? topicFromCard(same, id) : createOpenTopic(id);
    // TODOS T02：把定位目标写入详情对象；普通入口 target=0，行为与 3.4.6 完全一致。
    openTopic.targetCommentId = num(targetCommentId) || 0;
    anchorState.done = false;
    anchorState.target = openTopic.targetCommentId;
    if (anchorState.timer !== null) {
      clearTimeout(anchorState.timer);
      anchorState.timer = null;
    }
    comments.list = [];
    comments.paged = 0;
    comments.pages = 1;
    comments.error = '';
    comments.autoLoading = false;
    // 废弃上一条动态的在途评论请求，避免它的响应污染这一条
    comments.seq += 1;
    comments.locked = false;
    comments.lockTopic = '';
    renderTopicLayer();
    ui.stack.push('circle');
    // 先补详情再拉评论：详情接口匿名可读，能补全「无索引入口」缺失的正文与作者。
    loadTopicDetail(id).then(function () {
      // 私密帖不拉评论：站点评论接口可能对无权限用户返回错误或泄露摘要。
      if (openTopic && openTopic.allowRead !== false) loadComments(true);
    });
  }

  /**
   * 从 getDataByTopicId 的响应里取出动态对象。
   * 代理可能把站点 data 上抽一层，也可能是空数组（参数名传错时站点返回 []）。
   * @param {Object} res api.js envelope
   * @returns {Object|null} 原始动态对象，取不到返回 null
   */
  function pickDetail(res) {
    if (!res || !res.ok) return null;
    let d = res.data;
    if (Array.isArray(d)) d = d.length ? d[0] : null;
    if (d && typeof d === 'object' && !Array.isArray(d) &&
        d.topic_id === undefined && d.data && typeof d.data === 'object') {
      d = Array.isArray(d.data) ? (d.data.length ? d.data[0] : null) : d.data;
    }
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    return d;
  }

  /**
   * 把详情接口返回的原始对象合并进 openTopic。
   * 只覆盖「详情确实带了值」的字段：详情缺字段时保留列表页已有数据，绝不清空成 0。
   * @param {Object} raw 站点原始动态对象
   */
  function applyDetail(raw) {
    const d = normalizeTopic(raw);
    if (!d) return;
    // 帖子级门禁：详情明确 allow_read.allow=false 时，正文/附件一律不落进 openTopic，
    // 也不覆盖列表卡片带过来的数据；只打标记，由 renderTopicLayer 渲染统一提示。
    if (raw.allow_read && raw.allow_read.allow === false) {
      openTopic.allowRead = false;
      openTopic.role = d.role;
      openTopic.detail_loaded = true;
      openTopic.detail_error = '';
      openTopic.content = '';
      openTopic.images = [];
      openTopic.files = [];
      openTopic.videos = [];
      return;
    }
    if (raw.allow_read && raw.allow_read.allow !== false) openTopic.allowRead = true;
    const rawAuthor = raw.author || raw.user || {};
    const hasAuthor = !!(rawAuthor.name || rawAuthor.nickname || rawAuthor.display_name);
    const rawMeta = (raw.meta && typeof raw.meta === 'object') ? raw.meta : {};
    const rawVote = (rawMeta.vote && typeof rawMeta.vote === 'object') ? rawMeta.vote : {};
    const hasVote = hasAny(raw, ['vote', 'vote_count', 'likes']) ||
      hasAny(rawVote, ['up', 'count', 'vote']) || hasAny(rawMeta, ['vote']);
    const hasComment = hasAny(raw, ['comment_count', 'comments']) || hasAny(rawMeta, ['comment']);
    openTopic.detail_loaded = true;
    openTopic.detail_error = '';
    if (topicKey(d.topic_id) !== '') openTopic.topic_id = d.topic_id;
    if (d.title) openTopic.title = d.title;
    if (d.content) openTopic.content = d.content;
    if (d.type) openTopic.type = d.type;
    if (hasAuthor) openTopic.author = d.author;
    else if (!openTopic.author || !openTopic.author.name) openTopic.author = d.author;
    if (d.time) openTopic.time = d.time;
    if (hasVote) {
      openTopic.vote = d.vote;
      openTopic.vote_set = !!d.vote_set;
    }
    if (hasComment) openTopic.comment_count = d.comment_count;
    if (d.circle_name) openTopic.circle_name = d.circle_name;
    // 附件：详情接口可能带列表页没有的图片/视频/文件，只覆盖「确实有值」的部分
    if (d.images && d.images.length) openTopic.images = d.images;
    if (d.files && d.files.length) openTopic.files = d.files;
    if (d.videos && d.videos.length) openTopic.videos = d.videos;
  }

  /**
   * 拉取动态详情（getDataByTopicId）并重绘详情层。
   * 参数名必须是 `topic_id`：实测传 topicId 时站点返回空数组 [],
   * 传 topic_id 才返回完整动态对象（含 topic_id/date/title/content/author/meta）。
   * 失败时把详情层降级成可读文案，不影响评论继续加载。
   * @param {number|string} id 归一后的 topic_id
   * @returns {Promise<void>} 永不 reject
   */
  function loadTopicDetail(id) {
    const key = topicKey(id);
    return call('getDataByTopicId', { topic_id: id }).then(function (res) {
      // 用户已切到别的动态 / 关闭详情：整包丢弃
      if (!openTopic || topicKey(openTopic.topic_id) !== key) return;
      const raw = pickDetail(res);
      if (!raw) {
        if (!openTopic.detail_loaded) openTopic.detail_error = '动态详情暂时加载不出来，稍后再试';
        renderTopicLayer();
        return;
      }
      applyDetail(raw);
      renderTopicLayer();
    }).catch(function () {
      if (!openTopic || topicKey(openTopic.topic_id) !== key) return;
      if (!openTopic.detail_loaded) openTopic.detail_error = '动态详情暂时加载不出来，稍后再试';
      renderTopicLayer();
    });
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
    // 帖子级门禁：无权限时只渲染中文提示 + 返回按钮，不渲染正文/附件/评论/回复框。
    if (t.allowRead === false) {
      el.innerHTML =
        '<div class="tg-layer__head">' +
        '<button class="tg-layer__close" data-action="close" data-layer="circle" type="button">' + icon('i-close') + '</button>' +
        '<h2 class="tg-layer__title">动态详情</h2>' +
        '</div>' +
        '<div class="tg-layer__body tg-ctopic">' +
        '<div class="tg-ctopic__restricted">' + icon('i-clock') +
        '<p>这条动态仅圈内成员可见</p>' +
        '<button class="tg-btn tg-btn--ghost" type="button" data-action="close" data-layer="circle">返回</button>' +
        '</div></div>';
      return;
    }
    // 正文三态：有正文 → 正文；详情已就绪但为空 → (无正文)；否则 → 加载中 / 降级文案
    let body = '';
    if (t.content) {
      body = '<div class="tg-ctopic__content">' + esc(t.content) + '</div>';
    } else if (t.detail_error) {
      body = '<div class="tg-ctopic__content tg-ctopic__content--empty">' + esc(t.detail_error) + '</div>';
    } else if (t.detail_loaded) {
      body = '<div class="tg-ctopic__content tg-ctopic__content--empty">（无正文）</div>';
    } else {
      body = '<div class="tg-ctopic__content tg-ctopic__content--empty">正在加载动态正文…</div>';
    }
    // 作者：未知时给「加载中…」/「未知作者」，绝不渲染成「匿名」误导用户
    const authorName = (t.author && t.author.name)
      ? t.author.name
      : (t.detail_error ? '未知作者' : '加载中…');
    el.innerHTML =
      '<div class="tg-layer__head">' +
      '<button class="tg-layer__close" data-action="close" data-layer="circle" type="button">' + icon('i-close') + '</button>' +
      '<h2 class="tg-layer__title">动态详情</h2>' +
      '</div>' +
      '<div class="tg-layer__body tg-ctopic">' +
      '<header class="tg-ctopic__head">' +
      '<span class="tg-ctopic__avatar">' + authorAvatar(t.author) + '</span>' +
      '<div class="tg-ctopic__meta">' +
      '<span class="tg-ctopic__author">' + esc(authorName) + '</span>' +
      '<span class="tg-ctopic__time">' + ago(t.time) + (t.circle_name ? ' · ' + esc(t.circle_name) : '') + '</span>' +
      '</div>' +
      '</header>' +
      (t.title ? '<h3 class="tg-ctopic__title">' + esc(t.title) + '</h3>' : '') +
      body +
      attachmentsHTML(t) +
      '<footer class="tg-ctopic__foot">' +
      '<button class="tg-ctopic__vote' + (t.vote_set ? ' is-on' : '') + '" data-action="circle-vote-detail" type="button">' +
      icon('i-like') + '<span>' + numText(t.vote, '0') + '</span>' +
      '</button>' +
      '<span class="tg-ctopic__count">' + numText(t.comment_count) + ' 条评论</span>' +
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

  /**
   * 详情层是否仍停在指定动态上（用户可能已关闭或切到别的动态）。
   * 用 topicKey 做同类型比较：数字 131334 与字符串 '131334' 视为同一条，
   * 非数字 ID 也不会因为 num() 变 0 而互相误判。
   * @param {*} topicId
   * @returns {boolean}
   */
  function isCurrentTopic(topicId) {
    if (!openTopic) return false;
    const key = topicKey(topicId);
    return key !== '' && topicKey(openTopic.topic_id) === key;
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
   *   3. 过期响应（已切到别的动态）必须丢弃，避免污染当前详情；
   *   4. topicId 原样透传（非数字 ID 不得 num() 成 0，否则站点会返回别的动态的评论）；
   *   5. force=true 时无视「同一动态已有在途请求」的去重，用序号废弃旧响应——
   *      发完评论必须无条件重拉第一页并渲染，不能被上一次在途请求挡住。
   * @param {boolean} reset true = 从第一页重新拉取
   * @param {boolean} [force] true = 强制发起（忽略在途去重），供提交评论后刷新
   * @returns {Promise<void>}
   */
  function loadComments(reset, force) {
    if (!openTopic) return Promise.resolve();
    const key = topicKey(openTopic.topic_id);
    // 没有有效 ID（空 / 0）时请求会串到别的动态上，直接收敛成可读错误态
    if (key === '' || key === '0') {
      comments.locked = false;
      comments.list = [];
      comments.error = '这条动态已失效，请返回列表重新打开';
      renderCommentsError();
      return Promise.resolve();
    }
    // 同一条动态的在途请求去重；属于上一条动态的在途请求不拦，否则新详情会一直停在骨架屏。
    if (comments.locked && comments.lockTopic === key && !force) return Promise.resolve();
    const seq = comments.seq + 1;
    comments.seq = seq;
    comments.locked = true;
    comments.lockTopic = key;
    comments.error = '';
    if (reset) {
      comments.paged = 0;
      comments.list = [];
      comments.pages = 1;
      renderCommentsSkeleton();
    }
    const paged = comments.paged + 1;
    return call('getTopicCommentList', {
      // 一定是原始 ID：站点对 topicId=0 不报错、会返回别的动态的评论（串帖）
      topicId: openTopic.topic_id,
      paged: paged,
      // 默认 DESC；将来若要支持排序切换，只往 openTopic.orderBy 塞 'ASC'|'DESC'，
      // 白名单会把 'new' 这类站点不认的值兜回 DESC。
      orderBy: safeOrderBy(openTopic.orderBy)
    }).then(function (res) {
      // 已有更新的请求发出（如提交评论后的强制重拉）：本次响应整包丢弃。
      // 注意不能在这里清 locked —— 锁属于那条更新的在途请求。
      if (seq !== comments.seq) return;
      if (!isCurrentTopic(key)) return;
      comments.locked = false;
      if (!res || !res.ok) {
        // 失败必须收敛成可见状态（覆盖骨架屏），否则用户只看到「打不开」。
        comments.autoLoading = false;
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
      // 站点评论可能上百页；自动把剩余页拉完，避免用户只看到第一页以为「评论不全」。
      comments.autoLoading = comments.pages > paged && paged < AUTO_COMMENT_PAGES;
      renderComments();
      if (comments.autoLoading) {
        setTimeout(function () {
          if (isCurrentTopic(key)) loadComments(false, true);
        }, 80);
      }
    }).catch(function () {
      if (seq !== comments.seq) return;
      if (!isCurrentTopic(key)) return;
      comments.locked = false;
      comments.autoLoading = false;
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
      // VOTE R1：站点 getTopicCommentList 自带 vote:{up,down,picked}（一级/二级评论均带），
      // 已赞态与赞数以列表真值为准；voteX 回读仅用于写操作判真，无需额外查态请求。
      vote: (function () {
        const v = (c.vote && typeof c.vote === 'object') ? c.vote : {};
        return {
          up: num(v.up),
          down: num(v.down),
          picked: !!(v.picked || v.isset_up || v.isup)
        };
      })(),
      content: String(c.comment_content || c.content || c.comment || c.text || ''),
      author: {
        name: String(a.name || a.nickname || a.display_name || '匿名'),
        avatar: a.avatar || a.avatar_webp || a.user_avatar || a.avatar_url || '',
        // 3.3.3：评论作者 payload（实测 comment_author）同样带数字 id/link/lv/vip，透传供作者主页核验。
        siteId: num(a.id || a.user_id),
        link: String(a.link || ''),
        lv: String(a.lv || ''),
        vip: String(a.vip || '')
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

  /** VOTE R1：点赞门控（严格 ===true）。关闭态零渲染、零请求。 */
  function voteAddonOn() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on() === true);
  }

  /**
   * VOTE R1：单条评论的点赞按钮。仅门控开启且 voteX 可用时拼接；
   * 关闭态返回空串，commentHTML 输出与基线逐字节一致。
   * @param {Object} c 归一后的评论
   * @returns {string}
   */
  function commentVoteHTML(c) {
    if (!voteAddonOn() || !c) return '';
    const cid = num(c.id);
    if (!(cid > 0)) return '';
    const vx = TG.social && TG.social.voteX;
    if (!vx || typeof vx.peek !== 'function') return '';
    const v = c.vote || {};
    // 列表真值注入（pending 期不被覆盖），后续 tap 的 before 快照即取自此
    const entry = (typeof vx.seed === 'function'
      ? vx.seed('comment', cid, num(v.up), !!v.picked)
      : null) || vx.peek('comment', cid);
    const pending = !!(entry && entry.pending);
    const up = entry ? num(entry.up) : num(v.up);
    const on = entry ? !!entry.isset_up : !!v.picked;
    return '<button class="tg-cmtvote' + (on ? ' is-on' : '') + (pending ? ' is-pending' : '') +
      '" type="button" data-action="cmt-vote" data-cid="' + esc(cid) +
      '" aria-label="' + (on ? '取消点赞' : '点赞') + '">' +
      '<span class="tg-cmtvote__icon">' + icon('i-like') + '</span>' +
      '<span class="tg-cmtvote__count">' + (up > 0 ? String(up) : '赞') + '</span>' +
      '</button>';
  }

  /**
   * VOTE R1：评论 DOM 就绪后按 voteX 真值刷新按钮态（纯本地，不发请求）。
   */
  function hydrateCmtVotes() {
    if (!voteAddonOn()) return;
    const box = document.getElementById('cComments');
    const vx = TG.social && TG.social.voteX;
    if (!box || !vx || typeof vx.peek !== 'function' || typeof box.querySelectorAll !== 'function') return;
    let buttons = [];
    try {
      buttons = Array.prototype.slice.call(box.querySelectorAll('[data-action="cmt-vote"]'));
    } catch (err) {
      buttons = [];
    }
    for (let i = 0; i < buttons.length; i += 1) {
      const el = buttons[i];
      const cid = num(el.getAttribute && el.getAttribute('data-cid'));
      if (!(cid > 0)) continue;
      const entry = vx.peek('comment', cid);
      if (!entry) continue;
      const on = !!entry.isset_up;
      const pending = !!entry.pending;
      if (el.classList) {
        if (on) el.classList.add('is-on'); else el.classList.remove('is-on');
        if (pending) el.classList.add('is-pending'); else el.classList.remove('is-pending');
      }
      if (el.querySelector) {
        const count = el.querySelector('.tg-cmtvote__count');
        if (count && typeof count.textContent !== 'undefined') {
          count.textContent = entry.up > 0 ? String(entry.up) : '赞';
        }
      }
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('aria-label', on ? '取消点赞' : '点赞');
      }
    }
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
    // TODOS T02：保留 class="tg-comment" 精确形态（旧契约脚本按此精确计数，零回归）；
    // 定位独立语义由 data-comment-id 承担，高亮走 .tg-comment[data-comment-id].is-target，
    // 绝不复用通用 .is-target。原 tg-comment / tg-comment--child 规则一律不动。
    const cls = 'tg-comment' + (isChild ? ' tg-comment--child' : '');
    const cid = num(c.id);
    const dataId = cid > 0 ? ' data-comment-id="' + esc(cid) + '"' : '';
    const style = isChild ? ' style="margin-left: var(--sp-5)"' : '';
    // 正文为空时不留空 <p>，给占位文案，避免出现空瘪的评论行。
    const text = c.content
      ? esc(c.content)
      : '（这条评论没有文字内容）';
    // 评论头像可点击打开作者主页：评论作者通常无 id，authorPresetKey 走 name-hash 稳定 key。
    const authorKey = authorPresetKey(c.author || { name: name });
    return '<div class="' + cls + '"' + dataId + style + '>' +
      '<button class="tg-comment__avatar" type="button" data-action="open-author" data-key="' + esc(authorKey) +
        '" aria-label="查看 ' + esc(name) + ' 的主页" style="display:inline-flex;padding:0;margin:0;border:0;background:transparent;cursor:pointer;vertical-align:middle">' +
        ui.avatar(name, (c.author && c.author.avatar) || '', 'tg-avatar--32') + '</button>' +
      '<div class="tg-comment__body">' +
      '<div class="tg-comment__meta">' +
      '<span>' + esc(name) + '</span>' +
      (time ? '<span>' + time + '</span>' : '') +
      commentVoteHTML(c) +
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
      tryAnchorComment();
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
      tryAnchorComment();
      return;
    }
    let more = '';
    if (comments.autoLoading) {
      more = '<div class="tg-circle-more">正在加载全部评论 ' + comments.paged + '/' + comments.pages + '…</div>';
    } else if (comments.pages > 0 && comments.paged < comments.pages) {
      // 自动拉取中断时仍保留手动入口，用户不会卡在半截列表
      more = '<button class="tg-circle-more" data-action="circle-comments-more" type="button">' +
        icon('i-refresh') + '加载更多评论' + '</button>';
    }
    box.innerHTML = html.join('') + more;
    // VOTE R1：评论 DOM 就绪后按 voteX 真值刷新点赞按钮（门控关闭时零开销返回）。
    hydrateCmtVotes();
    // TODOS T02：评论 DOM 就绪后尝试定位（无目标时立即返回，零开销）。
    tryAnchorComment();
  }

  /**
   * TODOS T02 · 评论定位：按 num(data-comment-id)===target 找 DOM。
   * 命中 → scrollIntoView(block:center) + 独立类 .is-target + 2.6s 后淡出；
   * 未命中 → 自动加载更多页时下页重试；全部加载完仍未命中则静默清零（AC-C3）。
   * 全程不拼 CSS 选择器（避免转义问题）、不抛错、不触碰 markRead / 三分流。
   */
  function tryAnchorComment() {
    if (anchorState.done) return;
    const target = Number(anchorState.target) || 0;
    if (!target) return;
    const box = document.getElementById('cComments');
    if (!box) return;
    let hit = null;
    const nodes = box.querySelectorAll('[data-comment-id]');
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (num(el.getAttribute('data-comment-id')) === target) { hit = el; break; }
    }
    if (!hit) {
      // 自动翻页中：下一页 renderComments 会重试；否则目标不存在，静默结束。
      if (!comments.autoLoading) {
        anchorState.target = 0;
        if (openTopic) openTopic.targetCommentId = 0;
      }
      return;
    }
    const reduce = typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    try {
      if (typeof hit.scrollIntoView === 'function') {
        hit.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
      }
    } catch (err) { /* 老 WebView 不支持选项对象：忽略，不影响高亮 */ }
    hit.classList.add('is-target');
    anchorState.done = true;
    if (anchorState.timer !== null) clearTimeout(anchorState.timer);
    anchorState.timer = setTimeout(function () {
      hit.classList.remove('is-target');
      anchorState.timer = null;
    }, 2600);
    // 后续翻页 / 提交评论重渲染不再重复滚动。
    if (openTopic) openTopic.targetCommentId = 0;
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
      // 提交成功必须无条件重拉第一页并渲染：force 绕过「同动态在途请求」去重，
      // 否则上一次的拉取还没回来时，新评论不会立即出现在列表里。
      loadComments(true, true).then(function () {
        renderComments();
      });
      // 同步主列表评论数与详情层评论数
      const idx = feed.list.findIndex(function (item) {
        return topicKey(item.topic_id) === topicKey(openTopic.topic_id);
      });
      if (idx >= 0) {
        feed.list[idx].comment_count = num(feed.list[idx].comment_count) + 1;
      }
      if (openTopic) openTopic.comment_count = num(openTopic.comment_count) + 1;
      renderTopicLayer();
    }).catch(function () {
      if (btn) btn.classList.remove('is-loading');
      TG.toast('评论失败，请重试', 'warn');
    });
  }

  /** 详情层点赞（同样走 postVote 增量语义）。 */
  function voteDetail() {
    if (!openTopic) return;
    const wasOn = openTopic.vote_set;
    const wasVote = num(openTopic.vote);
    openTopic.vote_set = !wasOn;
    openTopic.vote = Math.max(0, wasVote + (wasOn ? -1 : 1));
    renderTopicLayer();
    const target = openTopic.topic_id;
    const idx = feed.list.findIndex(function (item) {
      return topicKey(item.topic_id) === topicKey(target);
    });
    postVoteUp(target).then(function (res) {
      const delta = voteDelta(res);
      if (delta === null) {
        openTopic.vote_set = wasOn;
        openTopic.vote = wasVote;
        renderTopicLayer();
        TG.toast((res && res.message) || '点赞失败，请重试', 'warn');
        return;
      }
      openTopic.vote = Math.max(0, wasVote + delta);
      openTopic.vote_set = delta > 0;
      renderTopicLayer();
      if (idx >= 0) {
        feed.list[idx].vote = openTopic.vote;
        feed.list[idx].vote_set = openTopic.vote_set;
        renderBody();
      }
    }).catch(function () {
      openTopic.vote_set = wasOn;
      openTopic.vote = wasVote;
      renderTopicLayer();
      TG.toast('点赞失败，请重试', 'warn');
    });
  }

  /* 发帖已统一到底栏第 4 格的邮件式整页（js/compose.js）：
     圈内旧「发动态」按钮与底部 sheet 已删除，写入仍走 insertCircleTopic，
     但分类/文案/校验由 compose.js 负责，避免两套界面两套口径。 */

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
    ui.on('circle-seg', function (el) {
      const seg = el.getAttribute('data-seg');
      if (fbSeg === seg) return;
      fbSeg = seg;
      renderBody();
    });
    ui.on('circle-bookmark', function (el) {
      const id = String(el.getAttribute('data-id') || '');
      if (!id || id === '0') return;
      if (topicBookmarks[id]) delete topicBookmarks[id];
      else topicBookmarks[id] = true;
      saveTopicBookmarks();
      renderBody();
      TG.toast(topicBookmarks[id] ? '已收藏' : '已取消收藏');
    });
    ui.on('circle-pick', function (el) {
      pickCircle(el.getAttribute('data-circle'));
    });
    ui.on('circle-more', function () {
      loadMore();
    });
    // 兼容任何残留的旧入口：不再弹 sheet，统一进底栏第 4 格的发帖整页
    ui.on('circle-post', function () {
      TG.app.go('compose');
    });
    // 站点文件附件的 link 常为 false，App 不伪造下载地址，明确提示去站点取
    ui.on('circle-file', function (el) {
      const name = el.getAttribute('data-name') || '附件';
      toast('附件请在站点灵异圈查看：' + name);
    });
    ui.on('circle-open', function (el) {
      // data-id 原样传（可能是非数字 ID）；data-index 可能为空（从作者页等入口进入），
      // 归一工作交给 openTopicDetail，避免这里提前 num() 把 null 变成 0。
      openTopicDetail(el.getAttribute('data-id'), el.getAttribute('data-index'));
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
    // force=true：即使上一次请求留下 locked，也要真的再发一次。
    ui.on('circle-comments-retry', function () {
      loadComments(true, true);
    });
    ui.on('circle-login', function () {
      if (TG.overlays && TG.overlays.auth && typeof TG.overlays.auth.open === 'function') {
        TG.overlays.auth.open({ reason: '登录后可浏览灵异圈' });
      }
    });
    // VOTE R1：评论点赞（门控关闭 / pending 期直接忽略，绝不连点叠加请求）
    ui.on('cmt-vote', function (el) {
      if (!voteAddonOn()) return;
      const cid = num(el && el.getAttribute && el.getAttribute('data-cid'));
      if (!(cid > 0)) return;
      if (el.classList && el.classList.contains('is-pending')) return;
      const vx = TG.social && TG.social.voteX;
      if (!vx || typeof vx.tap !== 'function') return;
      Promise.resolve(vx.tap('comment', cid)).catch(function () { /* 点击路径绝不抛错 */ });
    });
  }

  /**
   * 发帖成功后把新动态立刻置顶到当前信息流（≤300ms，不等下一次拉取）。
   * 只接受站点返回或已归一的对象；本地 id 仅在站点未回 id 时兜底，
   * 避免详情层把它当成别的动态。
   */
  function prependTopic(raw) {
    const t = normalizeTopic(raw);
    if (!t) return false;
    if (!t.topic_id) t.topic_id = 'local-' + Date.now();
    feed.list.unshift(t);
    feed.loaded = true;
    // 占住 60 秒静默刷新窗口：切回圈子时不会被第一页回包冲掉新卡
    feed.at = Date.now();
    renderBody();
    return true;
  }

  // VOTE R1：投票真值 / 回滚事件驱动按钮刷新（只处理 comment 命名空间，不碰 tg:vote）
  if (TG.bus && typeof TG.bus.on === 'function') {
    TG.bus.on('tg:voteX', function (payload) {
      if (!payload || payload.ns !== 'comment') return;
      hydrateCmtVotes();
    });
  }

  TG.circle = {
    mount: mount,
    update: update,
    openTopic: openTopicDetail,
    /**
     * TODOS T02：消息定位专用入口。index 必须留 undefined，
     * 绝不把评论 id 当动态索引（AC-C6）。原 openTopic(topicId,index) 原样保留。
     */
    openTopicAnchored: function (topicId, targetCommentId) {
      return openTopicDetail(topicId, undefined, targetCommentId);
    },
    listMyTopics: listMyTopics,
    normalizeTopic: normalizeTopic,
    join: join,
    bind: bind,
    prependTopic: prependTopic
  };
})(window.TG = window.TG || {});
