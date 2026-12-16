/**
 * social.js — 互动层：点赞 / 评论（列表 + 提交）/ 签到与积分。
 *
 * 数据真源一律是 talkghost.com，App 只做「读对齐 + 乐观反馈 + 失败回滚」，
 * 绝不在本地累加积分或伪造已签到。
 *
 * 对外契约（设计 §4.2，其余模块只许用这些）：
 *   TG.social.vote.get(id)            → Promise<{up, isset_up}>
 *   TG.social.vote.tap(id)            → Promise<boolean> 是否成功点亮
 *   TG.social.comments.fetch(id, paged, order) → Promise<{list, hasMore, total}>
 *   TG.social.comments.open(id)       → 打开评论层（层 30）
 *   TG.social.comments.submit(id, content)     → Promise<Envelope>
 *   TG.social.mission.refresh(force)  → Promise<missionVM|null>
 *   TG.social.mission.sign()          → Promise<Envelope>（站点回「已签到」时返回 ok:true + alreadySigned）
 *   TG.social.mission.maybeRefresh(force) → 进 Tab / 跨日自动刷新；force=true 无条件回源
 *   TG.social.feed.hotComments(n)     → Promise<Array> 今夜热评
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  const VOTE_TTL = 10 * 60 * 1000;
  const COMMENT_PAGE_SIZE = 20;
  // 一次进入把站点评论全部拉完（子回复随 HTML 一起解析），不要求用户上滑多次
  const AUTO_COMMENT_PAGES = 200;
  const DRAFT_DEBOUNCE = 600;
  const SUBMIT_TIMEOUT = 12000;
  const MAX_COMMENT = 500;
  const MIN_COMMENT = 2;

  /* ==========================================================================
   * 1. 点赞
   * ========================================================================== */

  /** @type {Object<string,{up:number|null, isset_up:boolean, at:number, pending:boolean}>} */
  const votes = {};

  function votesStore() {
    const raw = TG.store.get('votes', {});
    return raw && typeof raw === 'object' ? raw : {};
  }

  function saveVote(id, up, issetUp) {
    const all = votesStore();
    all[String(id)] = { up: up, isset_up: !!issetUp, at: Date.now() };
    TG.store.set('votes', all);
  }

  /** 本地缓存的点赞态（不发请求，供首屏立即渲染）。 */
  function peek(id) {
    const key = String(id);
    const mem = votes[key];
    if (mem) return mem;
    const disk = votesStore()[key];
    if (!disk) return null;
    votes[key] = {
      up: U.num(disk.up),
      isset_up: !!disk.isset_up,
      at: Number(disk.at) || 0,
      pending: false
    };
    return votes[key];
  }

  function fresh(entry) {
    return !!entry && Date.now() - entry.at < VOTE_TTL;
  }

  /**
   * 拉站点真值；force 时忽略 10 分钟缓存。
   * @param {string} id
   * @param {boolean} [force]
   */
  function get(id, force) {
    const key = String(id);
    const cached = peek(key);
    if (!force && fresh(cached) && cached.up !== null) return Promise.resolve(cached);
    return TG.api.call('getPostVote', { post_id: key }).then(function (env) {
      if (!env.ok || !env.data) {
        return cached || { up: null, isset_up: false, at: 0, pending: false };
      }
      const d = env.data;
      const entry = {
        up: U.num(d.up),
        isset_up: !!d.isset_up,
        at: Date.now(),
        pending: false
      };
      votes[key] = entry;
      saveVote(key, entry.up, entry.isset_up);
      TG.bus.emit('tg:vote', { id: key, up: entry.up, issetUp: entry.isset_up });
      return entry;
    });
  }

  /**
   * 点赞（乐观 +1，失败回滚）。未登录直接引导登录并保留重放动作。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  function tap(id) {
    const key = String(id);
    const session = TG.state.get('session');
    if (!session || !session.ok) {
      TG.overlays.auth.open({
        reason: '登录后可以点赞',
        replay: function () {
          tap(key);
        }
      });
      return Promise.resolve(false);
    }
    if (!TG.env.online()) {
      TG.toast('需要网络才能点赞', 'warn');
      return Promise.resolve(false);
    }
    const before = peek(key) || { up: null, isset_up: false, at: 0 };
    if (before.isset_up) {
      TG.toast('已经点过赞了');
      return Promise.resolve(false);
    }
    const base = before.up === null ? 0 : before.up;
    votes[key] = { up: base + 1, isset_up: true, at: Date.now(), pending: true };
    TG.bus.emit('tg:vote', { id: key, up: base + 1, issetUp: true, pending: true });

    const voteBody = { type: 'up', post_id: key };
    return TG.api.call('postVote', voteBody).then(function (env) {
      // 站点部分文章走 documentVote；postVote 参数不匹配时再试一次，避免误报失败
      if (!env.ok && (env.reason === 'param' || env.status === 400 || env.status === 422)) {
        return TG.api.call('documentVote', voteBody);
      }
      return env;
    }).then(function (env) {
      if (env.ok) {
        votes[key] = { up: base + 1, isset_up: true, at: Date.now(), pending: false };
        saveVote(key, base + 1, true);
        TG.bus.emit('tg:vote', { id: key, up: base + 1, issetUp: true });
        return true;
      }
      // 回滚
      votes[key] = { up: before.up, isset_up: before.isset_up, at: before.at, pending: false };
      TG.bus.emit('tg:vote', { id: key, up: before.up, issetUp: before.isset_up, rollback: true });
      if (env.reason === 'auth') {
        TG.overlays.auth.open({ reason: '登录后可以点赞' });
      } else {
        TG.toast(env.message || '点赞没成功，请稍后再试', 'warn');
      }
      return false;
    });
  }

  /* ==========================================================================
   * 1b. 通用投票器 voteX（评论 / 链接）
   *
   * 与上方 vote（文章 / 文档）刻意并列、互不复用：id 不同源（post_id / comment_id /
   * link_id），store key 必须隔离（votes / votes_comment / votes_link），
   * 写端点、写入参、回读判据全部由 VOTE_NS 配置驱动。
   * 状态机：门控 → 登录 → 网络 → pending → 乐观上屏 → 写 → 回读判真 → 固化 / 回滚。
   * 绝不保留「显示已赞但站点未记录」的假状态（Q1 实测 commentVote 存在 200 假成功）。
   * ========================================================================== */

  /** 命名空间配置（设计 §1.6）。 */
  const VOTE_NS = {
    comment: {
      ns: 'comment',
      writeEp: 'commentVote',
      idField: 'comment_id',
      readListEp: 'getTopicCommentList',
      readBackEp: 'commentVoteData',
      storeKey: 'votes_comment',
      readBack: 'bool',
      minInterval: 1200
    },
    link: {
      ns: 'link',
      writeEp: 'linkVote',
      idField: 'link_id',
      readListEp: 'getLinkVote',
      readBackEp: 'getLinkVote',
      storeKey: 'votes_link',
      readBack: 'int',
      minInterval: 0
    }
  };

  const VOTE_X_TTL = 10 * 60 * 1000;
  const voteXMem = { comment: {}, link: {} };
  const voteXLastWrite = { comment: 0, link: 0 };

  function voteXStore(ns) {
    return VOTE_NS[ns] ? voteXMem[ns] : null;
  }

  function voteXDisk(ns) {
    const cfg = VOTE_NS[ns];
    if (!cfg) return {};
    const box = TG.store.get(cfg.storeKey, null);
    return box && typeof box === 'object' ? box : {};
  }

  /** 本地缓存的投票态（不发请求）。 */
  function voteXPeek(ns, id) {
    const mem = voteXStore(ns);
    if (!mem) return null;
    const key = String(id === null || id === undefined ? '' : id);
    if (!key) return null;
    if (mem[key]) return mem[key];
    const hit = voteXDisk(ns)[key];
    if (!hit || typeof hit !== 'object') return null;
    const entry = {
      up: typeof hit.up === 'number' ? hit.up : 0,
      isset_up: !!hit.isset_up,
      at: Number(hit.at) || 0,
      pending: false
    };
    mem[key] = entry;
    return entry;
  }

  /** 固化到内存 + 持久化；pending 态只留内存，绝不落盘。 */
  function voteXSave(ns, id, entry) {
    const cfg = VOTE_NS[ns];
    const mem = voteXStore(ns);
    if (!cfg || !mem || !entry) return null;
    const key = String(id === null || id === undefined ? '' : id);
    if (!key) return null;
    const clean = {
      up: typeof entry.up === 'number' && isFinite(entry.up) ? entry.up : 0,
      isset_up: !!entry.isset_up,
      at: Number(entry.at) || Date.now(),
      pending: !!entry.pending
    };
    mem[key] = clean;
    if (!clean.pending) {
      const disk = voteXDisk(ns);
      disk[key] = { up: clean.up, isset_up: clean.isset_up, at: clean.at };
      TG.store.set(cfg.storeKey, disk);
    }
    return clean;
  }

  /** 用列表真值注入（评论来自 getTopicCommentList.vote，链接来自 getLinkVote）。 */
  function voteXSeed(ns, id, up, issetUp) {
    const entry = voteXPeek(ns, id) || { up: 0, isset_up: false, at: 0, pending: false };
    if (entry.pending) return entry; // pending 期不被列表态覆盖，避免打断乐观更新
    const n = U.num(up);
    return voteXSave(ns, id, {
      up: n === null ? 0 : Math.max(0, n),
      isset_up: !!issetUp,
      at: Date.now(),
      pending: false
    });
  }

  function voteXEmit(ns, id, entry, extra) {
    TG.bus.emit('tg:voteX', {
      ns: ns,
      id: String(id),
      up: entry ? entry.up : 0,
      issetUp: !!(entry && entry.isset_up),
      pending: !!(entry && entry.pending),
      rollback: !!(extra && extra.rollback)
    });
  }

  /** 统一回滚：恢复点击前快照 + rollback 事件 + 轻提示。 */
  function voteXFail(ns, id, before, env) {
    const rolled = voteXSave(ns, id, {
      up: before.up, isset_up: before.isset_up, at: before.at, pending: false
    });
    voteXEmit(ns, id, rolled, { rollback: true });
    if (env && env.reason === 'auth') {
      TG.overlays.auth.open({ reason: '登录后可以点赞' });
    } else {
      TG.toast((env && env.message) || '点赞没成功，请稍后再试', 'warn');
    }
    return false;
  }

  /**
   * 查状态：link 走 getLinkVote（含 10 分钟本地缓存）；comment 以列表注入为准。
   * @returns {Promise<Object|null>}
   */
  function voteXGet(ns, id) {
    const cfg = VOTE_NS[ns];
    if (!cfg) return Promise.resolve(null);
    const key = String(id === null || id === undefined ? '' : id);
    if (!key) return Promise.resolve(null);
    const hit = voteXPeek(ns, key);
    if (ns === 'comment' || (hit && !hit.pending && Date.now() - hit.at < VOTE_X_TTL)) {
      return Promise.resolve(hit);
    }
    const params = {};
    params[cfg.idField] = key;
    return TG.api.call(cfg.readListEp, params).then(function (env) {
      // status 0 = 网络/代理不可用，不做任何状态改写
      if (env.status !== 200) return hit || null;
      const d = env.data && typeof env.data === 'object' ? env.data : null;
      if (!d) return hit || null;
      const n = U.num(d.count);
      const entry = voteXSave(ns, key, {
        up: n === null ? 0 : Math.max(0, n),
        isset_up: !!d.isup,
        at: Date.now(),
        pending: false
      });
      voteXEmit(ns, key, entry);
      return entry;
    }).catch(function () { return hit || null; });
  }

  /**
   * 写后回读唯一判真：comment=commentVoteData（裸 bool），link=getLinkVote。
   * normalizeCall 把裸 false 判成 ok:false，但 status 仍 200 / data 仍为 false，
   * 因此用 status===200 + data 类型判定，避免把合法「未赞」误判成请求失败。
   * @returns {Promise<boolean>}
   */
  function voteXReadBack(ns, id, expectUp) {
    const cfg = VOTE_NS[ns];
    if (!cfg) return Promise.resolve(false);
    const key = String(id === null || id === undefined ? '' : id);
    const params = {};
    params[cfg.idField] = key;
    return TG.api.call(cfg.readBackEp, params).then(function (env) {
      if (cfg.readBack === 'bool') {
        return env.status === 200 && typeof env.data === 'boolean' && env.data === expectUp;
      }
      if (env.status !== 200 || !env.data || typeof env.data !== 'object') return false;
      return !!env.data.isup === expectUp;
    }).catch(function () { return false; });
  }

  /**
   * 点赞 / 取消。门控关闭直接返回 false（零入口零请求）。
   * @param {'comment'|'link'} ns
   * @param {string|number} id
   * @returns {Promise<boolean>} 站点真值确认后的最终状态是否成立
   */
  function voteXTap(ns, id) {
    const cfg = VOTE_NS[ns];
    if (!cfg) return Promise.resolve(false);
    if (!TG.addon || typeof TG.addon.on !== 'function' || TG.addon.on() !== true) {
      return Promise.resolve(false);
    }
    const key = String(id === null || id === undefined ? '' : id);
    if (!key) return Promise.resolve(false);

    const session = TG.state.get('session');
    if (!session || !session.ok) {
      TG.overlays.auth.open({
        reason: '登录后可以点赞',
        replay: function () { voteXTap(ns, key); }
      });
      return Promise.resolve(false);
    }
    if (!TG.env.online()) {
      TG.toast('需要网络才能点赞', 'warn');
      return Promise.resolve(false);
    }
    const current = voteXPeek(ns, key);
    if (current && current.pending) return Promise.resolve(false);
    // commentVote 有独立频控（invitation_error），全局最小间隔 + pending 期连点忽略
    if (cfg.minInterval > 0 && Date.now() - (voteXLastWrite[ns] || 0) < cfg.minInterval) {
      TG.toast('点的太快啦，稍后再试', 'warn');
      return Promise.resolve(false);
    }
    voteXLastWrite[ns] = Date.now();

    const before = current || { up: 0, isset_up: false, at: 0, pending: false };
    const base = typeof before.up === 'number' ? before.up : 0;
    const dir = before.isset_up ? -1 : 1;
    const expectUp = !before.isset_up;
    const expectCount = Math.max(0, base + dir);
    voteXSave(ns, key, { up: expectCount, isset_up: expectUp, at: Date.now(), pending: true });
    voteXEmit(ns, key, voteXPeek(ns, key));

    const params = {};
    params[cfg.idField] = key;
    params.type = 'up';
    return TG.api.call(cfg.writeEp, params).then(function (env) {
      if (ns === 'link') {
        // 写返回裸整数 1 / -1；必须严格等于预期方向，0/false/对象一律失败
        const resp = env.data;
        if (env.ok && typeof resp === 'number' && (resp === 1 || resp === -1) && resp === dir) {
          const final = voteXSave(ns, key, {
            up: expectCount, isset_up: expectUp, at: Date.now(), pending: false
          });
          voteXEmit(ns, key, final);
          return true;
        }
        return voteXFail(ns, key, before, env);
      }
      // comment 写返回 {comment_up,comment_down} 对象不足以判成功（实测假成功），一律回读
      if (!env.ok || env.reason === 'auth') return voteXFail(ns, key, before, env);
      return voteXReadBack(ns, key, expectUp).then(function (matched) {
        if (matched) {
          const final = voteXSave(ns, key, {
            up: expectCount, isset_up: expectUp, at: Date.now(), pending: false
          });
          voteXEmit(ns, key, final);
          return true;
        }
        return voteXFail(ns, key, before, {
          message: '点赞没成功，请稍后再试', reason: ''
        });
      });
    }).catch(function () {
      return voteXFail(ns, key, before, { message: '点赞没成功，请稍后再试', reason: '' });
    });
  }

  /* ==========================================================================
   * 2. 评论：解析
   * ========================================================================== */

  /** 评论正文：img → [alt]，br → 换行，其余标签剥离，空白折叠。 */
  function contentText(node) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    const imgs = clone.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i += 1) {
      const alt = imgs[i].getAttribute('alt') || '图片';
      imgs[i].replaceWith(document.createTextNode('[' + alt + ']'));
    }
    const brs = clone.querySelectorAll('br');
    for (let i = 0; i < brs.length; i += 1) brs[i].replaceWith(document.createTextNode('\n'));
    const raw = clone.textContent || '';
    return raw.replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }

  function firstText(root, selectors) {
    for (let i = 0; i < selectors.length; i += 1) {
      const node = root.querySelector(selectors[i]);
      if (node && String(node.textContent || '').trim()) {
        return String(node.textContent).trim();
      }
    }
    return '';
  }

  function avatarOf(root) {
    const img = root.querySelector('img.avatar') ||
      root.querySelector('img[class*="avatar"]') ||
      root.querySelector('figure img');
    if (!img) return '';
    const src = img.getAttribute('data-src') || img.getAttribute('src') || '';
    if (!src || src.indexOf('default-avatar') >= 0 || src.indexOf('default-i') >= 0) return '';
    return src;
  }

  function floorOf(root) {
    const node = root.querySelector('.comment-floor');
    const n = U.num(node ? node.textContent.replace(/[^\d]/g, '') : null);
    return n === null ? null : n;
  }

  /** 解析一条评论节点（含 1 层子评论）。 */
  function parseItem(li) {
    const article = li.querySelector('article') || li;
    const authorLink = article.querySelector('.comment-author a') ||
      article.querySelector('a[href*="/users/"]');
    const href = authorLink ? String(authorLink.getAttribute('href') || '') : '';
    const m = /\/users\/([^/?#]+)/.exec(href);
    const timeNode = article.querySelector('time');
    const iso = timeNode ? String(timeNode.getAttribute('datetime') || '') : '';
    const contentNode = article.querySelector('.comment-content-text') ||
      article.querySelector('.comment-content') ||
      article.querySelector('.comment-text');
    const out = {
      id: String((article.getAttribute('id') || '').replace('comment-', '') || ''),
      userId: m ? m[1] : '',
      name: firstText(article, ['.comment-author a', '.comment-author', 'a[href*="/users/"]']) || '匿名',
      avatar: avatarOf(article),
      content: contentText(contentNode),
      timeText: timeNode ? String(timeNode.textContent || '').trim() : '',
      timeISO: iso,
      floor: floorOf(article),
      replies: []
    };
    // 站点把子回复放在顶层 <li> 的直接子节点 <ul class="children">，
    // 它是 <article> 的兄弟节点。旧代码只在 article 内 query，子回复一条都拿不到。
    const nodes = [];
    [li, article].forEach(function (host) {
      if (!host || !host.querySelectorAll) return;
      const found = host.querySelectorAll('ul.children > li');
      for (let j = 0; j < found.length; j += 1) {
        if (nodes.indexOf(found[j]) < 0) nodes.push(found[j]);
      }
    });
    for (let i = 0; i < nodes.length; i += 1) {
      out.replies.push(parseItem(nodes[i]));
    }
    return out;
  }

  /**
   * 把 `{data:"<li>…"}` 片段解析成 Comment[]（主选 + 兜底，见设计 §4.5）。
   * @param {string} html
   * @returns {{list:Array, parsed:boolean}}
   */
  function parseList(html) {
    const src = String(html || '');
    if (!src.trim()) return { list: [], parsed: false };
    let doc = null;
    try {
      doc = new DOMParser().parseFromString('<ul id="w">' + src + '</ul>', 'text/html');
    } catch (err) {
      doc = null;
    }
    let nodes = doc ? Array.prototype.slice.call(doc.querySelectorAll('#w > li')) : [];
    if (!nodes.length && doc) {
      // 兜底：任何未嵌套在 li 内的 li
      nodes = Array.prototype.slice.call(doc.querySelectorAll('li')).filter(function (li) {
        return !li.parentElement || li.parentElement.tagName !== 'LI';
      });
    }
    if (!nodes.length) {
      try {
        const doc2 = new DOMParser().parseFromString(src, 'text/html');
        nodes = Array.prototype.slice.call(doc2.querySelectorAll('li')).filter(function (li) {
          return !li.parentElement || li.parentElement.tagName !== 'LI';
        });
      } catch (err) {
        nodes = [];
      }
    }
    const list = nodes.map(parseItem).filter(function (c) {
      return c.content || c.name !== '匿名';
    });
    return { list: list, parsed: list.length > 0 };
  }

  /**
   * 把 wp/v2/comments 的结构化 JSON 归一成与 parseItem 相同的 Comment 形状。
   * 仅在 getCommentList 的 HTML 解析失败时兜底，避免站点改 HTML 结构后评论区空白。
   * @param {*} raw
   * @returns {Object|null}
   */
  function fromWpComment(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const avatars = raw.author_avatar_urls || {};
    const avatar = avatars[96] || avatars[48] || avatars[24] || '';
    const rendered = raw.content && typeof raw.content.rendered === 'string' ? raw.content.rendered : '';
    let holder = null;
    try {
      holder = document.createElement('div');
      holder.innerHTML = rendered;
    } catch (err) {
      holder = null;
    }
    return {
      id: String(raw.id || ''),
      userId: String(raw.author || ''),
      name: String(raw.author_name || '匿名'),
      avatar: String(avatar),
      content: holder ? contentText(holder) : String(rendered).replace(/<[^>]+>/g, ' ').trim(),
      timeText: String(raw.date || ''),
      timeISO: String(raw.date_gmt || ''),
      floor: null,
      replies: []
    };
  }

  /**
   * 结构化兜底：wp/v2/comments 返回真实 JSON（含 author_avatar_urls）。
   * 走 /api/wp 的 GET 分支，path 必须是正则允许的 'wp/v2/comments'（查询放 body）。
   * @param {string} id
   * @param {number} page
   */
  function fetchCommentsStructured(id, page) {
    return TG.api.wp({
      path: 'wp/v2/comments',
      method: 'GET',
      body: { post: Number(id) || id, per_page: COMMENT_PAGE_SIZE, page: page }
    }).then(function (env) {
      if (!env.ok || !Array.isArray(env.data)) return null;
      const list = env.data.map(fromWpComment).filter(Boolean);
      // 只有满页才可能有下一页；旧的 >=10 阈值会在 10~19 条评论时多拉一页，
      // 站点每页返回同一批评论，去重后虽然没有重复但会误判「还有更多」。
      return list.length
        ? { list: list, hasMore: list.length >= COMMENT_PAGE_SIZE, total: null, error: '' }
        : null;
    }).catch(function () {
      return null;
    });
  }

  /**
   * 取一页评论。
   * @param {string} id
   * @param {number} [paged]
   * @param {'desc'|'asc'} [order]
   */
  function fetchComments(id, paged, order) {
    const page = Math.max(1, Number(paged) || 1);
    const sort = order === 'asc' ? 'asc' : 'desc';
    return TG.api.call('getCommentList', {
      post_id: String(id),
      paged: String(page),
      order: sort
    }).then(function (env) {
      if (!env.ok) {
        return { list: [], hasMore: false, total: null, error: env.message || '评论没加载出来', reason: env.reason };
      }
      const payload = env.data;
      const html = typeof payload === 'string' ? payload : (payload && payload.data) || '';
      const parsed = parseList(html);
      if (!parsed.parsed) {
        const isEnd = /没有更多|no more/i.test(String(html));
        if (isEnd) {
          return { list: [], hasMore: false, total: null, error: '', ended: true };
        }
        // HTML 结构可能被站点改动：改用 wp/v2/comments 的结构化 JSON 兜底。
        return fetchCommentsStructured(id, page).then(function (fallback) {
          if (fallback) return fallback;
          return { list: [], hasMore: false, total: null, error: '评论加载异常，可在浏览器查看' };
        });
      }
      const total = U.num(payload && payload.pages);
      return {
        list: parsed.list,
        // 满页即认为可能还有下一页；不足一页直接结束（避免死循环）
        hasMore: parsed.list.length >= COMMENT_PAGE_SIZE / 2,
        total: total,
        error: ''
      };
    });
  }

  /* ==========================================================================
   * 3. 评论：提交兼容链（A1 → A2 → /api/wp）
   * ========================================================================== */

  const VARIANTS = ['a1', 'a2', 'wp'];

  function savedVariant() {
    const v = TG.store.get('comment_variant', '');
    return VARIANTS.indexOf(v) >= 0 ? v : '';
  }

  function rememberVariant(v) {
    TG.store.set('comment_variant', v);
  }

  /** 判定一步的结局：stop（停链）/ next（下一步）/ done（成功）。 */
  function judge(env, step) {
    if (env.ok) return 'done';
    const msg = String(env.message || '');
    const reason = env.reason || TG.api.classify(env);
    if (env.status === 401 || reason === 'auth') return 'stop-auth';
    if (reason === 'moderated' || /审核|待审|敏感|禁止|频率|太快|间隔|重复/.test(msg)) return 'stop-moderated';
    if (env.status === 0 || env.status >= 500 || env.status === 404) return 'stop-network';
    if (env.status === 400 || env.status === 422 || reason === 'param') {
      // A1 参数不匹配 → 试 A2；A2 仍参数错误 → 试 WP
      return step === 'wp' ? 'stop-param' : 'next';
    }
    return step === 'wp' ? 'done-fail' : 'next';
  }

  function stepA1(id, content) {
    return TG.api.call('commentSubmit', { post_id: String(id), content: content }, { timeout: SUBMIT_TIMEOUT });
  }

  function stepA2(id, content) {
    return TG.api.call('commentSubmit', {
      post_id: String(id),
      content: content,
      comment: content
    }, { timeout: SUBMIT_TIMEOUT });
  }

  function stepWp(id, content) {
    return TG.api.wp({
      path: 'wp/v2/comments',
      method: 'POST',
      body: { post: Number(id) || id, content: content }
    });
  }

  /**
   * 发表评论（最多 3 步，按设计 §4.6 判定表）。
   * @param {string} id
   * @param {string} content
   * @param {string} [parent]
   * @returns {Promise<{ok:boolean, message:string, reason?:string, variant?:string}>}
   */
  function submit(id, content, parent) {
    const text = String(content || '').trim();
    if (text.length < MIN_COMMENT) return Promise.resolve({ ok: false, message: '评论至少 2 个字', reason: 'param' });
    if (text.length > MAX_COMMENT) return Promise.resolve({ ok: false, message: '评论最多 500 字', reason: 'param' });
    const session = TG.state.get('session');
    if (!session || !session.ok) {
      return Promise.resolve({ ok: false, message: '请先登录', reason: 'auth' });
    }
    const body = parent ? text : text; // parent 预留：站点字段未确证，不猜参数名
    const order = savedVariant() === 'wp' ? ['wp', 'a1', 'a2']
      : savedVariant() === 'a2' ? ['a2', 'wp', 'a1']
        : ['a1', 'a2', 'wp'];

    function run(index) {
      if (index >= order.length) {
        return { ok: false, message: '发送失败，内容已保留', reason: 'network' };
      }
      const step = order[index];
      const job = step === 'a1' ? stepA1(id, body)
        : step === 'a2' ? stepA2(id, body)
          : stepWp(id, body);
      return job.then(function (env) {
        const verdict = judge(env, step);
        if (verdict === 'done') {
          rememberVariant(step);
          return { ok: true, message: env.message || '', variant: step, data: env.data };
        }
        if (verdict === 'next') return run(index + 1);
        const reason = verdict.replace('stop-', '');
        return { ok: false, message: env.message || '发送失败', reason: reason, variant: step };
      });
    }
    return Promise.resolve(run(0));
  }

  /* ==========================================================================
   * 4. 评论页（层 30）
   * ========================================================================== */

  const C = {
    articleId: null,
    order: 'desc',
    paged: 0,
    hasMore: true,
    loading: false,
    list: [],
    total: null,
    error: '',
    draftTimer: 0
  };

  function itemHTML(c, nested) {
    const replies = (c.replies || []).map(function (r) {
      return '<div class="tg-cmt__reply">' +
        ui.avatar(r.name, r.avatar, 'tg-avatar--32') +
        '<div class="tg-cmt__main">' +
          '<div class="tg-cmt__head"><span class="tg-cmt__name">' + esc(r.name) + '</span>' +
            '<span class="tg-cmt__replyto">回复</span></div>' +
          '<div class="tg-cmt__text">' + esc(r.content) + '</div>' +
          (r.timeText ? '<div class="tg-cmt__time">' + esc(r.timeText) + '</div>' : '') +
        '</div></div>';
    }).join('');
    return '<div class="tg-cmt"' + (nested ? ' data-nested="1"' : '') + '>' +
      ui.avatar(c.name, c.avatar, 'tg-avatar--32') +
      '<div class="tg-cmt__main">' +
        '<div class="tg-cmt__head">' +
          '<span class="tg-cmt__name">' + esc(c.name) + '</span>' +
          (c.floor ? '<span class="tg-cmt__floor">' + c.floor + ' 楼</span>' : '') +
        '</div>' +
        '<div class="tg-cmt__text">' + esc(c.content) + '</div>' +
        (c.timeText ? '<div class="tg-cmt__time">' + esc(c.timeText) + '</div>' : '') +
        replies +
      '</div>' +
      '</div>';
  }

  function listHTML() {
    if (C.error) {
      return ui.errorBox({ title: C.error, desc: '评论在站点侧渲染，可点右上角去浏览器查看', view: '' });
    }
    if (!C.list.length && C.hasMore) {
      return '<div class="tg-cmt__loading">正在加载评论…</div>';
    }
    if (!C.list.length) {
      return '<div class="tg-cmt__empty">还没有评论</div>' +
        '<div class="tg-cmt__emptydesc">说说你的看法</div>' +
        (TG.state.get('session').ok
          ? '<button class="tg-btn tg-btn--primary tg-cmt__writefirst" type="button" data-action="comment-focus">写第一条</button>'
          : '');
    }
    const rows = C.list.map(function (c) {
      return itemHTML(c, false);
    }).join('');
    const end = C.hasMore
      ? '<div class="tg-cmt__more" data-ref="more">' + (C.loading ? '加载中…' : '上滑加载更多') + '</div>'
      : '<div class="tg-cmt__end">没有更多评论了</div>';
    return rows + end;
  }

  function inputHTML() {
    const session = TG.state.get('session');
    if (!session.ok) {
      return '<button class="tg-btn tg-btn--primary tg-cmt__login" type="button" data-action="login">' +
        icon('i-login') + '<span>登录后参与评论</span></button>';
    }
    const draft = draftOf(C.articleId);
    return '<div class="tg-cmt__inputbar">' +
      '<input class="tg-cmt__input" id="cmtInput" type="text" maxlength="' + MAX_COMMENT + '" ' +
        'placeholder="说点什么…" aria-label="评论内容" value="' + esc(draft) + '" />' +
      '<button class="tg-cmt__send" type="button" data-action="comment-send" aria-label="发送" disabled>发送</button>' +
      '</div>';
  }

  function renderComments(replaceBar) {
    const el = ui.layer('comments');
    if (!el) return;
    if (replaceBar || !el.querySelector('.tg-bar')) {
      el.innerHTML = '<div class="tg-bar">' +
        '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="comments">' + icon('i-back') + '</button>' +
        '<div class="tg-bar__title">评论 <span data-ref="cmtCount">' + (C.total === null ? '' : C.total) + '</span></div>' +
        '<button class="tg-comments__sort" type="button" data-action="comment-sort">' +
          (C.order === 'desc' ? '最新' : '最早') + icon('i-chevron') + '</button>' +
        '</div>' +
        '<div class="tg-comments__body" data-ref="cmtBody"></div>' +
        '<div class="tg-comments__foot" data-ref="cmtFoot"></div>';
    }
    const body = el.querySelector('[data-ref="cmtBody"]');
    const foot = el.querySelector('[data-ref="cmtFoot"]');
    const count = el.querySelector('[data-ref="cmtCount"]');
    if (count) count.textContent = C.total === null ? '' : String(C.total);
    if (body) body.innerHTML = listHTML();
    if (foot) foot.innerHTML = inputHTML();
    bindInput();
    syncSendState();
  }

  function draftOf(id) {
    const d = TG.store.get('draft_comment', null);
    if (!d || String(d.postId) !== String(id)) return '';
    if (Date.now() - (Number(d.at) || 0) > 7 * 864e5) return '';
    return String(d.content || '');
  }

  function saveDraft(id, content) {
    if (!id) return;
    if (!content) {
      TG.store.del('draft_comment');
      return;
    }
    TG.store.set('draft_comment', { postId: String(id), content: content, at: Date.now() });
  }

  function bindInput() {
    const el = ui.layer('comments');
    if (!el) return;
    const input = el.querySelector('#cmtInput');
    if (!input) return;
    input.addEventListener('input', function () {
      syncSendState();
      clearTimeout(C.draftTimer);
      const articleId = C.articleId;
      const value = input.value;
      C.draftTimer = setTimeout(function () {
        saveDraft(articleId, value.trim());
      }, DRAFT_DEBOUNCE);
    });
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        sendCurrent();
      }
    });
  }

  function syncSendState() {
    const el = ui.layer('comments');
    if (!el) return;
    const input = el.querySelector('#cmtInput');
    const btn = el.querySelector('.tg-cmt__send');
    if (!input || !btn) return;
    const len = input.value.trim().length;
    const busy = btn.getAttribute('data-busy') === '1';
    btn.disabled = busy || len < MIN_COMMENT || len > MAX_COMMENT;
  }

  function loadMore() {
    if (!C.articleId || C.loading || !C.hasMore) return Promise.resolve();
    const articleIdAtStart = C.articleId;
    C.loading = true;
    const nextPage = C.paged + 1;
    renderComments(false);
    return fetchComments(C.articleId, nextPage, C.order).then(function (res) {
      C.loading = false;
      C.paged = nextPage;
      if (res.error) {
        C.error = res.error;
        C.hasMore = false;
      } else {
        C.error = '';
        // 站点 getCommentList 会忽略 paged、每次返回同一批；必须按 id 去重，
        // 否则「加载更多」会把同一页重复塞进列表，看起来像评论不全/重复。
        const seen = {};
        C.list.forEach(function (c) { seen[String(c.id)] = true; });
        const fresh = res.list.filter(function (c) {
          const id = String(c.id);
          if (seen[id]) return false;
          seen[id] = true;
          return true;
        });
        C.list = C.list.concat(fresh);
        C.hasMore = !!res.hasMore && fresh.length > 0;
        // 站点给的 pages 是分页数不是条数；列表拉完就用以真实渲染条数为准，
        // 还有下一页时保留入口处的站点计数（articles[].comments）
        if (!C.hasMore) C.total = C.list.length;
        else if (res.total !== null && res.total !== undefined) C.total = res.total;
      }
      renderComments(false);
      // 自动续拉直到站点没有新评论（或到达安全上限），用户不需要上滑翻页
      if (C.hasMore && !C.error && C.paged < AUTO_COMMENT_PAGES) {
        setTimeout(function () {
          if (C.articleId === articleIdAtStart) loadMore();
        }, 80);
      }
      return res;
    });
  }

  /**
   * 打开评论层。
   * @param {string} id
   * @param {{order?:'desc'|'asc'}} [opts]
   */
  function openComments(id, opts) {
    const articleId = String(id || '');
    if (!articleId) return;
    const article = TG.data.byId(articleId);
    if (C.articleId !== articleId) {
      C.articleId = articleId;
      C.list = [];
      C.paged = 0;
      C.hasMore = true;
      C.error = '';
      C.total = U.num(article && article.comments);
      C.order = (opts && opts.order) || 'desc';
    }
    const el = ui.layer('comments');
    if (!el) return;
    el.innerHTML = '<div class="tg-bar">' +
      '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="close" data-layer="comments">' + icon('i-back') + '</button>' +
      '<div class="tg-bar__title">评论 <span data-ref="cmtCount">' + (C.total === null ? '' : C.total) + '</span></div>' +
      '<button class="tg-comments__sort" type="button" data-action="comment-sort">' +
        (C.order === 'desc' ? '最新' : '最早') + icon('i-chevron') + '</button>' +
      '</div>' +
      '<div class="tg-comments__body" data-ref="cmtBody"><div class="tg-cmt__loading">正在加载评论…</div></div>' +
      '<div class="tg-comments__foot" data-ref="cmtFoot"></div>';
    ui.stack.push('comments');
    bindScroll();
    C.loading = false;
    renderComments(false);
    loadMore();
  }

  function bindScroll() {
    const el = ui.layer('comments');
    if (!el || el.getAttribute('data-bound') === '1') return;
    el.setAttribute('data-bound', '1');
    const body = el.querySelector('[data-ref="cmtBody"]');
    if (!body) return;
    body.addEventListener('scroll', function () {
      if (body.scrollTop + body.clientHeight >= body.scrollHeight - 200) loadMore();
    }, { passive: true });
  }

  function sendCurrent() {
    const el = ui.layer('comments');
    if (!el) return;
    const input = el.querySelector('#cmtInput');
    const btn = el.querySelector('.tg-cmt__send');
    if (!input || !btn) return;
    if (btn.getAttribute('data-busy') === '1') return;
    const content = input.value.trim();
    if (content.length < MIN_COMMENT) {
      TG.toast('评论至少 2 个字');
      return;
    }
    btn.setAttribute('data-busy', '1');
    btn.disabled = true;
    btn.textContent = '发送中';
    submit(C.articleId, content).then(function (res) {
      btn.removeAttribute('data-busy');
      btn.textContent = '发送';
      if (res.ok) {
        input.value = '';
        saveDraft(C.articleId, '');
        TG.toast('评论成功');
        C.paged = 0;
        C.list = [];
        C.hasMore = true;
        C.order = 'desc';
        renderComments(false);
        C.loading = true;
        loadMore();
        TG.bus.emit('tg:comments', { id: C.articleId });
        return;
      }
      if (res.reason === 'auth') {
        TG.overlays.auth.open({
          reason: '登录后可以评论',
          replay: function () {
            sendCurrent();
          }
        });
        syncSendState();
        return;
      }
      btn.textContent = '重试';
      btn.disabled = false;
      TG.toast(res.message || '发送失败，内容已保留', 'warn');
      saveDraft(C.articleId, content);
    });
  }

  /* ==========================================================================
   * 5. 签到 / 积分（missionVM，诚实降级）
   * ========================================================================== */

  const MISSION_TTL = 60 * 1000;

  /** 本地日期串（YYYY-MM-DD），offset = -1 即昨天（连续签到判定用）。 */
  function dayStr(offset) {
    const d = new Date();
    d.setDate(d.getDate() + (offset || 0));
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }

  function pick(obj, keys) {
    if (!obj || typeof obj !== 'object') return null;
    for (let i = 0; i < keys.length; i += 1) {
      const path = keys[i].split('.');
      let cur = obj;
      for (let j = 0; j < path.length; j += 1) {
        if (cur === null || cur === undefined || typeof cur !== 'object') {
          cur = undefined;
          break;
        }
        cur = cur[path[j]];
      }
      const n = U.num(cur);
      if (n !== null) return n;
    }
    return null;
  }

  /**
   * 站点布尔字段归一。
   * 兼容 true/false、1/0、"1"/"0"、"true"/"false"（大小写与首尾空格不限）
   * 以及 yes/no / Y/N / on/off 这类主题改写后的取值。
   * **判断不出来必须返回 null**：绝不能用 false 冒充「未签到」
   * （§4.4 禁止用 0 表示未知，否则用户网站已签、App 仍显示未签到）。
   * @param {*} value
   * @returns {boolean|null}
   */
  function boolOf(value) {
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      if (s === '1' || s === 'true' || s === 'yes' || s === 'y' || s === 'on' || s === '已签到') return true;
      if (s === '0' || s === 'false' || s === 'no' || s === 'n' || s === 'off' || s === '未签到') return false;
      return null;
    }
    return null;
  }

  /**
   * 把站点日期值归一成 'YYYY-MM-DD'（用于「今天签过没有」的判定）。
   * 支持秒级时间戳、毫秒级时间戳、'YYYY-MM-DD'、'YYYY-MM-DD HH:mm:ss'。
   * 解析不出来返回 ''（调用方据此判定为「未知」，不当作 false）。
   * @param {*} value
   * @returns {string}
   */
  function dayOf(value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'number') {
      const n = value > 1e11 ? Math.floor(value / 1000) : value;
      if (!(n > 0)) return '';
      const d = new Date(n * 1000);
      return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(value).trim());
    if (!m) return '';
    return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  }

  /** 站点把签到字段包在 payload.mission 里，这里统一取出「真正的 mission 对象」。 */
  function missionOf(payload) {
    if (payload && typeof payload === 'object' && payload.mission && typeof payload.mission === 'object') {
      return payload.mission;
    }
    return payload || {};
  }

  /**
   * 判定「今天是否已签到」。
   * 真机现象：用户已在网站签到，App 仍显示未签到（点了才提示重复）。
   * 原因是站点字段名不止一种，旧实现只认 mission.signed / is_sign / today_signed。
   * 这里按「布尔字段 → 日期字段 → 今日明细 → 本地缓存」四层依次判定，
   * 任何一层给不出结论就继续往下，全部判不出来返回 null（未知，不冒充 false）。
   * @param {Object} payload getUserMission 的 data
   * @param {Object|null} cached 本地缓存 vm
   * @returns {boolean|null}
   */
  function signedOf(payload, cached) {
    const mission = missionOf(payload);
    const tk = mission.tk || (payload && payload.tk) || {};
    const data = (payload && payload.data && typeof payload.data === 'object') ? payload.data : {};
    const candidates = [
      mission.signed,
      mission.is_sign,
      mission.isSign,
      mission.signed_today,
      mission.today_signed,
      mission.todaySigned,
      mission.sign_status,
      tk.signed,
      tk.is_sign,
      tk.today_signed,
      payload && payload.signed,
      payload && payload.is_sign,
      payload && payload.today_signed,
      data.signed,
      data.is_sign,
      data.today_signed
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      const b = boolOf(candidates[i]);
      if (b !== null) return b;
    }
    // 日期型判定：站点可能只在「签到日期」字段里体现今天签过。
    // 只把「等于今天」当作已签，日期不等时不返回 false（该字段也可能表示上次/下次签到，不能反推）。
    const today = U.today();
    const dateCandidates = [
      mission.sign_date,
      mission.signed_date,
      mission.last_sign_date,
      tk.sign_date,
      tk.signed_date,
      tk.last_sign_date
    ];
    for (let i = 0; i < dateCandidates.length; i += 1) {
      if (dayOf(dateCandidates[i]) === today) return true;
    }
    // 今日签到明细：站点用 mission_today_list 记当天签到记录，有记录即已签
    const todayList = (payload && payload.mission_today_list) || (payload && payload.today_list) ||
      mission.today_list;
    if (Array.isArray(todayList) && todayList.length > 0) return true;
    if (cached && cached.signed === true && cached.date === U.today()) return true;
    return null;
  }

  function taskPctOf(task) {
    if (task === null || task === undefined) return null;
    if (typeof task === 'object') {
      const done = U.num(task.done);
      const total = U.num(task.total);
      if (done !== null && total !== null && total > 0) return Math.round((done / total) * 100);
      return null;
    }
    const n = U.num(task);
    if (n === null) return null;
    if (n > 0 && n <= 1) return Math.round(n * 100);
    return U.clamp(n, 0, 100);
  }

  /**
   * 由站点 payload 建 missionVM（§4.4 规则，禁止用 0 冒充未知）。
   * @param {Object} missionPayload getUserMission 的 data
   * @param {Object} userPayload getUserInfo 的 data
   * @param {Object|null} cached 旧缓存
   */
  function buildVM(missionPayload, userPayload, cached) {
    const payload = missionPayload || {};
    const mission = missionOf(payload);
    const user = userPayload || {};
    const userData = user.user_data || user.data || {};
    // 连续天数在 mission.tk 里（站点结构 {mission:{date,credit,tk:{days,...}}}），
    // 旧代码只读了 payload.tk，导致「连续签到」永远是 —
    const tk = mission.tk || payload.tk || (userData && userData.tk) || {};

    const myCredit = pick(payload, ['my_credit', 'mission.my_credit']);
    const missionCredit = pick(payload, ['credit', 'mission.credit']);
    let credit = myCredit;
    let creditSource = myCredit !== null ? 'my_credit' : '';
    if (credit === null && missionCredit !== null) {
      credit = missionCredit;
      creditSource = 'credit';
    }
    if (credit === null) {
      credit = pick(userData, ['credit', 'my_credit']);
      creditSource = credit === null ? '' : 'user_data.credit';
    }

    let days = U.num(tk.days);
    if (days === null) days = U.num(tk.continue_days);
    if (days === null) days = U.num(mission.days);
    if (days === null) days = U.num(mission.continue_days);
    let daysSource = days !== null ? 'mission.tk.days' : '';
    if (days === null) {
      // 站点确实没给天数时，用本地连续记录兜底（签到成功时写入），
      // 避免「已签到却只显示 —」
      const local = TG.store.get('streak', null);
      if (local && local.date === U.today()) {
        days = U.num(local.days);
        daysSource = days !== null ? 'local.streak' : '';
      }
    }
    const money = pick(userData, ['money']);
    const taskPct = taskPctOf(userData.task !== undefined ? userData.task : payload.task);

    const fetchedAt = U.nowISO();
    const vm = {
      signed: signedOf(payload, cached),
      days: days,
      credit: credit,
      money: money,
      taskPct: taskPct,
      known: {
        credit: credit !== null,
        days: days !== null,
        money: money !== null,
        task: taskPct !== null
      },
      sources: { credit: creditSource, days: daysSource },
      fetchedAt: fetchedAt,
      stale: false,
      expired: false,
      date: U.today()
    };
    if (cached && cached.signed === true && cached.date === U.today() && vm.signed === null) {
      vm.signed = true;
    }
    if (vm.signed === true && vm.known.days && vm.days === 0) {
      vm.days = cached && cached.date === U.today() ? (cached.days || 1) : 1;
    }
    vm.stale = false;
    vm.expired = false;
    return vm;
  }

  function cacheMission(vm) {
    TG.store.set('mission', vm);
    TG.state.set({ mission: vm, missionAt: Date.now() });
    TG.bus.emit('tg:mission', vm);
  }

  /**
   * 日历与积分/连续天数同源刷新：只触发加载，日历 VM 独立存放。
   * skipCalendar=true 供补签成功后的精确控制（日历由日历模块自己 force 回源一次），
   * 避免同源刷新与补签回源重复打接口。
   */
  function syncCalendar(force, skipCalendar) {
    if (skipCalendar === true) return;
    if (!TG.calendar || typeof TG.calendar.load !== 'function') return;
    const sm = typeof TG.calendar.current === 'function' ? TG.calendar.current() : U.today().slice(0, 7);
    Promise.resolve(TG.calendar.load(sm, force === true)).catch(function () { /* 日历失败不影响签到主链路 */ });
  }

  function staleFromCache() {
    const cached = TG.store.get('mission', null);
    if (!cached || typeof cached !== 'object') return null;
    const at = Date.parse(String(cached.fetchedAt || '')) || 0;
    const age = at ? Date.now() - at : Infinity;
    const vm = Object.assign({}, cached, {
      stale: age > 10 * 60 * 1000,
      expired: age > 24 * 3600 * 1000
    });
    return vm;
  }

  let refreshing = null;

  /**
   * 刷新签到与积分。
   * @param {boolean} [force] 忽略 60 秒节流
   */
  function refreshMission(force, opts) {
    // 调试注入态（?demo=mission / mission-unknown / offline）不覆盖，保证截图分支稳定
    if (TG.state.get('demo')) return Promise.resolve(TG.state.get('mission'));
    const session = TG.state.get('session');
    if (!session || !session.ok) {
      TG.state.set({ mission: null });
      TG.store.del('mission');
      return Promise.resolve(null);
    }
    if (!TG.env.online()) {
      const cached = staleFromCache();
      if (cached) {
        TG.state.set({ mission: cached });
        TG.bus.emit('tg:mission', cached);
      }
      return Promise.resolve(cached);
    }
    const last = Number(TG.state.get('missionAt') || 0);
    if (!force && Date.now() - last < MISSION_TTL) {
      return Promise.resolve(TG.state.get('mission'));
    }
    if (refreshing) return refreshing;

    const cached = (TG.state.get('mission') || TG.store.get('mission', null));
    refreshing = Promise.all([
      TG.api.call('getUserMission', { count: 7, paged: 1 }),
      TG.api.call('getUserInfo', {})
    ]).then(function (res) {
      refreshing = null;
      const missionEnv = res[0] || { ok: false };
      const userEnv = res[1] || { ok: false };
      if (!missionEnv.ok && !userEnv.ok) {
        const fallback = staleFromCache();
        if (fallback) {
          fallback.stale = true;
          TG.state.set({ mission: fallback });
          TG.bus.emit('tg:mission', fallback);
          return fallback;
        }
        return null;
      }
      const vm = buildVM(missionEnv.data || {}, userEnv.data || {}, cached);
      vm.fetchedAt = U.nowISO();
      cacheMission(vm);
      // 日历与积分/连续天数同一刷新时机（AC-6/AC-7）；force 一并透传。
      syncCalendar(force, opts && opts.skipCalendar);
      return vm;
    }).catch(function () {
      refreshing = null;
      return staleFromCache();
    });
    return refreshing;
  }

  /**
   * 自动刷新（进 Tab >60s / 跨日时）。
   * @param {boolean} [force] true = 无条件回源（进「我的」Tab 且本地状态不可信时使用）。
   *   真机现象「网站已签、App 仍显示未签到」的根因就是这里只吃 60 秒节流的本地缓存：
   *   用户在网站签完立刻回 App，还在节流窗口内，界面就一直是未签到。
   */
  function maybeRefresh(force) {
    if (TG.state.get('demo')) return Promise.resolve(TG.state.get('mission'));
    const session = TG.state.get('session');
    if (!session || !session.ok) return Promise.resolve(null);
    if (force) return refreshMission(true);
    const vm = TG.state.get('mission') || TG.store.get('mission', null);
    const at = vm ? (Date.parse(String(vm.fetchedAt || '')) || 0) : 0;
    const crossDay = !!(vm && vm.date && vm.date !== U.today());
    if (!vm || crossDay || Date.now() - at > MISSION_TTL) return refreshMission(true);
    return Promise.resolve(vm);
  }

  /** 签到：先写站点，再立刻重拉（不做本地自增）。 */
  function signMission() {
    const session = TG.state.get('session');
    if (!session || !session.ok) {
      TG.overlays.auth.open({
        reason: '登录后可以签到',
        replay: function () {
          signMission();
        }
      });
      return Promise.resolve({ ok: false, message: '请先登录', reason: 'auth' });
    }
    if (!TG.env.online()) {
      TG.toast('离线，无法签到', 'warn');
      return Promise.resolve({ ok: false, message: '离线，无法签到', reason: 'network' });
    }
    return TG.api.call('userMission', {}).then(function (env) {
      if (!env.ok) {
        const msg = String(env.message || '');
        // 站点回「今日已签到 / 重复签到」：这不是失败，直接把状态改成已签到并明说，
        // 不能让界面停在「立刻签到」让用户反复点。
        if (/已签|已经签到|重复签到|签到过|already/i.test(msg) || env.reason === 'already_signed') {
          markSignedLocally();
          TG.toast('今天已经签过了', 'info');
          return { ok: true, alreadySigned: true, status: env.status, data: env.data, message: '今天已经签过了', reason: '' };
        }
        if (!msg) {
          TG.toast('签到失败，请重试', 'warn');
          return { ok: false, status: env.status, message: '签到失败，请重试', reason: env.reason };
        }
        TG.toast(msg, 'warn');
        return env;
      }
      TG.toast('签到成功，正在同步积分…');
      return refreshMission(true).then(function (vm) {
        const today = U.today();
        const prev = TG.store.get('streak', null) || {};
        const prevDays = U.num(prev.days);
        let streak = 1;
        if (prev.date === today) {
          streak = prevDays !== null && prevDays > 0 ? prevDays : 1;
        } else if (prev.date === dayStr(-1)) {
          streak = (prevDays || 0) + 1;
        }
        TG.store.set('streak', { days: streak, date: today });

        const base = vm || TG.state.get('mission') || {};
        const siteDays = U.num(base.days);
        const days = siteDays !== null && siteDays > 0 ? siteDays : streak;
        const patched = Object.assign({}, base, {
          signed: true,
          days: days,
          known: Object.assign({}, base.known, { days: true }),
          date: today
        });
        cacheMission(patched);
        TG.toast('签到成功，连续 ' + days + ' 天');
        return env;
      });
    });
  }

  /** 把「今天已签到」写进缓存（站点已签 / 签到成功都走这里）。 */
  function markSignedLocally() {
    const today = U.today();
    const prev = TG.store.get('streak', null) || {};
    const prevDays = U.num(prev.days);
    let streak = prev.date === today ? (prevDays || 1) : 1;
    TG.store.set('streak', { days: streak, date: today });
    const base = TG.state.get('mission') || TG.store.get('mission', null) || {};
    if (!base || typeof base !== 'object') return;
    const patched = Object.assign({}, base, {
      signed: true,
      days: U.num(base.days) !== null && U.num(base.days) > 0 ? base.days : streak,
      known: Object.assign({}, base.known, { days: true }),
      date: today
    });
    cacheMission(patched);
  }

  /* ==========================================================================
   * 6. 今夜热评（发现页模块）
   * ========================================================================== */

  /** 解析 getNewComments 的单条记录（结构不同于列表 HTML）。 */
  function newCommentItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const user = raw.user || {};
    const post = raw.post || {};
    const link = String(post.link || '');
    const m = /\/(\d+)\.html/.exec(link);
    const timeHtml = String(raw.date || '');
    const tMatch = /datetime="([^"]+)"/.exec(timeHtml);
    const timeText = timeHtml.replace(/<[^>]+>/g, '').trim();
    const content = String(raw.content || '').replace(/\s+/g, ' ').trim();
    if (!content) return null;
    return {
      userId: user.id ? String(user.id) : '',
      name: String(user.name || '匿名'),
      avatar: String(user.avatar || ''),
      content: content,
      postId: m ? m[1] : '',
      postTitle: String(post.title || ''),
      timeText: timeText,
      timeISO: tMatch ? tMatch[1] : ''
    };
  }

  /**
   * 取最新评论（发现页「今夜热评」）。
   * @param {number} [count]
   */
  function hotComments(count) {
    return TG.api.call('getNewComments', { count: String(count || 2), paged: '1' }).then(function (env) {
      if (!env.ok) return [];
      const payload = env.data;
      const list = Array.isArray(payload) ? payload
        : (payload && Array.isArray(payload.data)) ? payload.data : [];
      return list.map(newCommentItem).filter(Boolean).slice(0, count || 2);
    });
  }

  /* ==========================================================================
   * 7. 事件
   * ========================================================================== */

  ui.on('comment-open', function (el) {
    openComments(el.getAttribute('data-id'));
  });

  ui.on('comment-sort', function () {
    C.order = C.order === 'desc' ? 'asc' : 'desc';
    C.list = [];
    C.paged = 0;
    C.hasMore = true;
    C.loading = true;
    renderComments(true);
    loadMore();
  });

  ui.on('comment-send', function () {
    sendCurrent();
  });

  ui.on('comment-focus', function () {
    const el = ui.layer('comments');
    const input = el && el.querySelector('#cmtInput');
    if (input) {
      input.focus();
      return;
    }
    openComments(C.articleId);
  });

  ui.on('comment-from-hot', function (el) {
    const id = el.getAttribute('data-post') || el.getAttribute('data-id');
    if (!id) return;
    TG.reader.open(id);
    openComments(id);
  });

  // 阅读页点赞后同步其它视图的点赞数
  TG.bus.on('tg:vote', function () {
    if (TG.views && TG.views.isMounted('discover')) TG.views.update('discover');
  });

  // 日历首次联动：mission 数据已到但日历尚未加载时补拉一次（非 force，优先吃缓存）。
  // 后续刷新的日历回源由 refreshMission() 内的 syncCalendar 负责，避免重复请求。
  TG.bus.on('tg:mission', function () {
    if (!TG.calendar || typeof TG.calendar.load !== 'function') return;
    if (TG.calendar.vm && TG.calendar.vm()) return;
    syncCalendar(false, false);
  });

  TG.social = {
    vote: { get: get, tap: tap, peek: peek },
    /** 通用投票器：评论 / 链接；与 vote（文章 / 文档）命名空间严格隔离。 */
    voteX: {
      NS: VOTE_NS,
      peek: voteXPeek,
      get: voteXGet,
      tap: voteXTap,
      seed: voteXSeed,
      save: voteXSave,
      readBack: voteXReadBack
    },
    comments: {
      fetch: fetchComments,
      parse: parseList,
      open: openComments,
      submit: submit,
      current: function () {
        return C.articleId;
      }
    },
    mission: {
      refresh: refreshMission,
      sign: signMission,
      maybeRefresh: maybeRefresh,
      build: buildVM
    },
    /** 日历只读访问器：返回 TG.calendar 模块（渲染与数据由 calendar.js 负责）。 */
    calendar: {
      current: function () {
        return TG.calendar && typeof TG.calendar.current === 'function' ? TG.calendar.current() : '';
      },
      load: function (sm, force) {
        return TG.calendar && typeof TG.calendar.load === 'function'
          ? TG.calendar.load(sm, force)
          : Promise.resolve(null);
      },
      vm: function () {
        return TG.calendar && typeof TG.calendar.vm === 'function' ? TG.calendar.vm() : null;
      }
    },
    feed: { hotComments: hotComments }
  };
})(window.TG = window.TG || {});
