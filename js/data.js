/**
 * data.js — 本地内容索引与用户沉淀（收藏 / 阅读进度）。
 *
 * 数据源优先级：
 *   1. data/articles.js（window.TALKGHOST_DATA，100 篇预抓取基线）
 *   2. tg_sync_articles（/api/sync 增量补充，只有元信息，正文按需拉）
 *
 * 该层不碰 DOM，只提供纯数据视图。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const store = TG.store;

  /** 合并后的活列表缓存（按日期倒序）。 */
  let cache = null;

  /**
   * 会话内临时文章 stub（消息跳帖 / 我的发布跳阅读页用）。
   * 只写内存：不写 localStorage，也不进 all() 派生的发现/书库/搜索列表。
   */
  const ephemeral = new Map();

  /** 任何数据写入后调用，纠正缓存。 */
  function invalidate() {
    cache = null;
  }

  TG.bus.on('tg:data', invalidate);

  /** 基线数据包（缺失时给空结构，任何调用都不会炸）。 */
  function base() {
    const data = window.TALKGHOST_DATA;
    if (!data || !Array.isArray(data.articles)) {
      return { source: '', fetchedAt: '', categories: [], articles: [] };
    }
    return data;
  }

  /** 增量同步进来的文章（只有元信息）。 */
  function liveRaw() {
    const list = store.get('sync_articles', []);
    return Array.isArray(list) ? list : [];
  }

  /**
   * 全部文章，date 倒序。
   * @returns {Array<Object>}
   */
  function all() {
    if (cache) return cache;
    const map = new Map();
    base().articles.forEach(function (item) {
      if (item && item.id) map.set(String(item.id), item);
    });
    liveRaw().forEach(function (item) {
      if (item && item.id && !map.has(String(item.id))) map.set(String(item.id), item);
    });
    cache = Array.from(map.values()).sort(function (a, b) {
      return U.parseDate(b.date) - U.parseDate(a.date);
    });
    return cache;
  }

  /**
   * @param {string} id
   * @returns {Object|null}
   */
  function byId(id) {
    const key = String(id == null ? '' : id);
    if (!key) return null;
    const list = all();
    for (let i = 0; i < list.length; i += 1) {
      if (String(list[i].id) === key) return list[i];
    }
    // 本地索引未命中：查会话内临时注册的 stub，供 reader.open(id) 通过校验。
    if (ephemeral.has(key)) return ephemeral.get(key);
    return null;
  }

  /**
   * 注册一个临时文章 stub，让 reader.open(id) 的本地索引校验通过。
   * reader 随后会走 hydrateBody() → /api/article/<id> 拉真实正文；本函数不写盘。
   * @param {{id:string, title?:string, url?:string, date?:string, excerpt?:string, categories?:Array}} article
   */
  function registerEphemeral(article) {
    if (!article || typeof article !== 'object') return;
    const id = String(article.id == null ? '' : article.id).trim();
    if (!id) return;
    ephemeral.set(id, {
      id: id,
      title: String(article.title || '帖子'),
      url: String(article.url || ''),
      date: String(article.date || ''),
      excerpt: String(article.excerpt || ''),
      categories: Array.isArray(article.categories) ? article.categories.slice() : []
    });
  }

  /**
   * 留痕去重键：文章按数字 id，圈子按 topicKey(topicId||id)。
   * 老记录无 source 一律按 article 解释（向后兼容）。
   * @param {Object} item
   * @returns {string}
   */
  function myPostRecordKey(item) {
    const rec = item && typeof item === 'object' ? item : {};
    const source = rec.source === 'circle' ? 'circle' : 'article';
    const raw = source === 'circle' ? (rec.topicId || rec.id) : rec.id;
    const key = String(raw == null ? '' : raw).trim();
    return source + ':' + key;
  }

  /** @returns {Array<Object>} 本机发帖留痕（仅含本 App 发布的帖子）。 */
  function myPostsLocal() {
    const list = store.get('my_posts', []);
    if (!Array.isArray(list)) return [];
    // 读时给老记录补默认 source，避免把历史文章误标成圈子帖。
    return list.map(function (item) {
      if (item && typeof item === 'object' && !item.source) {
        const copy = {};
        Object.keys(item).forEach(function (k) { copy[k] = item[k]; });
        copy.source = 'article';
        return copy;
      }
      return item;
    });
  }

  /**
   * 发帖成功后本地留痕：去重、unshift、上限 50 条。
   * source==='circle' 时可用 topicId/circleName/content 记录圈子动态兜底。
   * 覆盖范围仅 article/circle（App 内只有这两个发布入口）；快讯等站点类型
   * 不写本机留痕，统一走网络源，拿不到就诚实降级（Q6 拍板，不扩展结构）。
   * @param {{source?:string, id:string, topicId?:string, title?:string, url?:string,
   *          date?:string, circleName?:string, content?:string}} post
   */
  function recordMyPost(post) {
    if (!post || typeof post !== 'object') return;
    const source = post.source === 'circle' ? 'circle' : 'article';
    const topicId = String(post.topicId == null ? '' : post.topicId).trim();
    const id = String(post.id == null ? '' : post.id).trim();
    const keyRaw = source === 'circle' ? (topicId || id) : id;
    if (!keyRaw) return;
    const key = myPostRecordKey({
      source: source,
      id: source === 'circle' ? keyRaw : id,
      topicId: source === 'circle' ? keyRaw : ''
    });
    const list = myPostsLocal().filter(function (item) {
      return myPostRecordKey(item) !== key;
    });
    const record = {
      source: source,
      id: source === 'circle' ? keyRaw : id,
      title: String(post.title || ''),
      url: String(post.url || ''),
      date: String(post.date || '')
    };
    if (source === 'circle') {
      record.topicId = keyRaw;
      record.circleName = String(post.circleName || '');
      record.content = String(post.content || '');
    }
    list.unshift(record);
    store.set('my_posts', list.slice(0, 50));
  }

  /**
   * 分类矩阵（真实计数，字段来自 articles[].categories）。
   * @returns {Array<{name:string, count:number, firstId:string|null}>}
   */
  function categories() {
    const names = base().categories || [];
    const list = all();
    return names.map(function (name) {
      const items = list.filter(function (item) {
        return (item.categories || []).indexOf(name) >= 0;
      });
      return {
        name: name,
        count: items.length,
        firstId: items.length ? String(items[0].id) : null
      };
    });
  }

  /**
   * 按月归档（时间倒序，组内 date 倒序）。
   * @returns {Array<{key:string, label:string, items:Array}>}
   */
  function months() {
    const groups = new Map();
    all().forEach(function (item) {
      const key = String(item.date || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(key)) return;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    return Array.from(groups.keys())
      .sort()
      .reverse()
      .map(function (key) {
        return {
          key: key,
          label: U.fmtMonth(key + '-01 00:00:00'),
          items: groups.get(key)
        };
      });
  }

  /**
   * 本地搜索：标题 + 摘要 + 正文（大小写不敏感）。
   * @param {string} query
   * @returns {Array<Object>}
   */
  function search(query) {
    const kw = String(query == null ? '' : query).trim().toLowerCase();
    if (!kw) return [];
    return all().filter(function (item) {
      const title = String(item.title || '').toLowerCase();
      if (title.indexOf(kw) >= 0) return true;
      const excerpt = String(item.excerpt || '').toLowerCase();
      if (excerpt.indexOf(kw) >= 0) return true;
      const body = (item.paragraphs || []).join('\n').toLowerCase();
      return body.indexOf(kw) >= 0;
    }).slice(0, 50);
  }

  /**
   * 阅读进度（0–1），无记录返回 null（禁止用 0 冒充「没读过」）。
   * @param {string} id
   * @returns {number|null}
   */
  function progress(id) {
    const rec = store.get('progress_' + String(id || ''), null);
    if (!rec || typeof rec !== 'object') return null;
    const p = U.num(rec.p);
    if (p === null) return null;
    return U.clamp(p, 0, 1);
  }

  /**
   * 写阅读进度（阅读页滚动节流调用）。
   * @param {string} id
   * @param {number} ratio 0–1
   */
  function setProgress(id, ratio) {
    const key = String(id || '');
    if (!key) return;
    store.set('progress_' + key, {
      p: Number(U.clamp(ratio, 0, 1).toFixed(4)),
      at: Date.now()
    });
  }

  /** @returns {string[]} 本地收藏 id 列表 */
  function bookmarks() {
    const list = store.get('bookmarks', []);
    return Array.isArray(list) ? list.map(function (id) {
      return String(id);
    }) : [];
  }

  /** @param {string} id */
  function isSaved(id) {
    return bookmarks().indexOf(String(id || '')) >= 0;
  }

  /**
   * 切换收藏。true = 已收藏，false = 已取消。
   * @param {string} id
   * @returns {boolean}
   */
  function toggleSaved(id) {
    const key = String(id || '');
    if (!key) return false;
    const list = bookmarks();
    const idx = list.indexOf(key);
    if (idx >= 0) {
      list.splice(idx, 1);
      store.set('bookmarks', list);
      TG.bus.emit('tg:bookmarks', { id: key, saved: false });
      return false;
    }
    list.unshift(key);
    store.set('bookmarks', list);
    TG.bus.emit('tg:bookmarks', { id: key, saved: true });
    return true;
  }

  /** @returns {Array<Object>} 已存在的收藏文章（按收藏顺序） */
  function savedArticles() {
    return bookmarks().map(byId).filter(function (item) {
      return !!item;
    });
  }

  /**
   * 收藏页统计：共 N 篇 · 已读完 M 篇（读完 X%）。
   * 「读完」判定为进度 ≥ 0.9。
   */
  function savedSummary() {
    const items = savedArticles();
    let read = 0;
    items.forEach(function (item) {
      const p = progress(item.id);
      if (p !== null && p >= 0.9) read += 1;
    });
    return {
      total: items.length,
      read: read,
      pct: items.length ? Math.round((read / items.length) * 100) : 0
    };
  }

  /**
   * 榜单数据：comments 降序 → date 降序（本地确定性指标，不编造热度）。
   * @param {number} limit
   */
  function hot(limit) {
    const n = Number(limit) || 10;
    return all().slice().sort(function (a, b) {
      const ca = U.num(a.comments);
      const cb = U.num(b.comments);
      const da = ca === null ? -1 : ca;
      const db = cb === null ? -1 : cb;
      if (db !== da) return db - da;
      return U.parseDate(b.date) - U.parseDate(a.date);
    }).slice(0, n);
  }

  /** 焦点货架：最新 N 篇。 */
  function newest(limit) {
    return all().slice(0, Number(limit) || 8);
  }

  /** 排序后的列表（按 state.list.sort）。 */
  function sorted(mode) {
    if (mode === 'hot') return hot(all().length);
    return all();
  }

  /**
   * 相关故事：同首分类、排除自身、日期倒序。
   * @param {string} id
   * @param {number} [limit]
   */
  function related(id, limit) {
    const item = byId(id);
    if (!item) return [];
    const cat = (item.categories || [])[0];
    if (!cat) return [];
    return all().filter(function (other) {
      return String(other.id) !== String(item.id) && (other.categories || []).indexOf(cat) >= 0;
    }).slice(0, Number(limit) || 3);
  }

  /**
   * 作者聚合（本地索引即可满足作者页展示，避免额外网络往返）。
   * @param {string} key author_id
   * @returns {{key:string, name:string, avatar:string, bio:string, url:string, posts:Array}|null}
   */
  function authorOf(key) {
    const id = String(key || '');
    if (!id) return null;
    const posts = all().filter(function (item) {
      return String(item.author_id || '') === id;
    });
    if (!posts.length) return null;
    const head = posts[0];
    return {
      key: id,
      name: head.author || id,
      avatar: head.author_avatar || '',
      bio: head.author_bio || '',
      url: head.author_url || '',
      posts: posts
    };
  }

  /**
   * 增量同步：代理可用时补充新文章元信息；失败静默（离线优先）。
   * @param {boolean} [force]
   */
  function sync(force) {
    if (!TG.env.proxyOk || !TG.env.online()) {
      return Promise.resolve({ ok: false, status: 0, message: '离线，跳过同步', reason: 'network' });
    }
    const lastAt = U.num(store.get('sync_at', 0)) || 0;
    if (!force && Date.now() - lastAt < 6 * 3600 * 1000) {
      return Promise.resolve({ ok: true, skipped: true, count: 0 });
    }
    const head = all()[0];
    return TG.api.sync(head ? head.date : '', 20).then(function (env) {
      if (!env.ok && env.reason === 'auth') return env; // 匿名同步失败不影响阅读
      if (!env.ok) return env;
      const body = env.data || {};
      const posts = Array.isArray(body.posts) ? body.posts : [];
      if (posts.length) {
        const known = new Set(all().map(function (item) {
          return String(item.id);
        }));
        const merged = liveRaw().slice();
        posts.forEach(function (post) {
          if (post && post.id && !known.has(String(post.id))) merged.push(post);
        });
        store.set('sync_articles', merged);
        invalidate();
        TG.bus.emit('tg:data', { source: 'sync', count: posts.length });
      }
      store.set('sync_at', Date.now());
      store.set('sync_date', body.updatedAt || '');
      return { ok: true, count: posts.length, mode: body.mode || '' };
    }).catch(function () {
      return { ok: false, status: 0, message: '同步失败', reason: 'network' };
    });
  }

  TG.data = {
    all: all,
    byId: byId,
    registerEphemeral: registerEphemeral,
    myPostsLocal: myPostsLocal,
    recordMyPost: recordMyPost,
    categories: categories,
    months: months,
    search: search,
    progress: progress,
    setProgress: setProgress,
    bookmarks: bookmarks,
    isSaved: isSaved,
    toggleSaved: toggleSaved,
    savedArticles: savedArticles,
    savedSummary: savedSummary,
    hot: hot,
    newest: newest,
    sorted: sorted,
    related: related,
    authorOf: authorOf,
    sync: sync,
    fetchedAt: function () {
      return base().fetchedAt || '';
    },
    source: function () {
      return base().source || '';
    },
    invalidate: invalidate
  };
})(window.TG = window.TG || {});
