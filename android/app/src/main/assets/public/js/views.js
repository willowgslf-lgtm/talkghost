/**
 * views.js — 三个内容 Tab 的 mount / update：发现、书库、收藏。
 *
 * 约定：
 *   · 行模板全部来自 TG.ui.row（不在本文件拼行内结构）
 *   · 所有点击走 data-action 委托，列表行绝不单独 addEventListener
 *   · 每个 Tab 都有 skeleton / empty / error 三态（文案取 PRD §5.x 原文）
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;

  const mounted = { discover: false, library: false, saved: false, me: false, circle: false, compose: false };
  /** T00/T02/T04：拓展包隐藏路由，仅在开关开启时挂载（关闭态不出现在 mounted 里）。 */
  /** FEATURES2：第二梯队 4 个隐藏屏同样纳入门控，关闭态不挂载、不渲染、不发请求。 */
  const ADDON_VIEWS = ['guishi', 'gold', 'notices', 'task', 'doc', 'ask', 'links'];
  const BATCH = 20;
  /** 首屏榜单只渲染 Top 5（同屏可见 F+R+C 三种密度），展开后给完整 10 条。 */
  const REDUCE = typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** @param {string} tab */
  function screen(tab) {
    return document.getElementById('screen-' + tab);
  }

  function idle(fn) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(fn, { timeout: 800 });
    } else {
      setTimeout(fn, 32);
    }
  }

  /* ==========================================================================
   * 发现
   * ========================================================================== */

  function sectionHead(title, count, extra) {
    return '<header class="tg-sec__head">' +
      '<h2 class="tg-sec__title">' + esc(title) + '</h2>' +
      (count ? '<span class="tg-sec__count">' + esc(count) + '</span>' : '') +
      (extra || '') +
      '</header>';
  }

  /** 发现页三种密度：推荐（X 信息流）/ 最新（紧凑行）/ 热榜（序号榜）。 */
  const FEEDS = [
    { key: 'rec', label: '推荐' },
    { key: 'new', label: '最新' },
    { key: 'hot', label: '热榜' }
  ];
  const FEED_POSTS = 20;

  /** 今夜热评缓存：null 未取 | 'hidden' 失败隐藏 | Array 结果 */
  let hotComments = null;
  /** 推荐流游标（posts 已去掉精选大卡那篇） */
  let feedState = { posts: [], rendered: 0 };

  function currentFeed() {
    const feed = TG.state.get('list.feed');
    return feed === 'new' || feed === 'hot' ? feed : 'rec';
  }

  function feedTabsHTML() {
    const cur = currentFeed();
    return '<div class="tg-feedtabs" role="tablist" aria-label="信息流切换">' +
      FEEDS.map(function (item) {
        const active = item.key === cur;
        return '<button class="tg-feedtabs__btn' + (active ? ' is-active' : '') + '" type="button" role="tab"' +
          ' data-action="feed" data-feed="' + item.key + '"' +
          ' aria-selected="' + (active ? 'true' : 'false') + '">' + esc(item.label) + '</button>';
      }).join('') +
      '</div>';
  }

  function voteOf(id) {
    return TG.social && TG.social.vote ? TG.social.vote.peek(id) : null;
  }

  function postHTML(item) {
    const session = TG.state.get('session');
    return ui.row.post(item, {
      // 未登录不展示点赞数（站点对匿名只给 isset_up 语义，展示数字容易误导）
      vote: session && session.ok ? voteOf(item.id) : null,
      saved: TG.data.isSaved(item.id)
    });
  }

  function hotCommentsHTML() {
    if (!Array.isArray(hotComments) || !hotComments.length) return '';
    return '<section class="tg-hotcmt" data-ref="hotcmt">' +
      '<header class="tg-hotcmt__head">' +
        '<span class="tg-hotcmt__title">今夜热评</span>' +
        '<span class="tg-sec__count">来自最新评论</span>' +
      '</header>' +
      hotComments.map(function (c) {
        return '<button class="tg-hotcmt__item" type="button" data-action="comment-from-hot" data-post="' + esc(c.postId) + '">' +
          ui.avatar(c.name, c.avatar, 'tg-avatar--32') +
          '<span class="tg-hotcmt__main">' +
            '<span class="tg-hotcmt__who">' + esc(c.name) + '</span>' +
            '<span class="tg-hotcmt__text">' + esc(c.content) + '</span>' +
            '<span class="tg-hotcmt__from">来自《' + esc(c.postTitle || '未命名') + '》</span>' +
          '</span>' +
          '</button>';
      }).join('') +
      '</section>';
  }

  function rankEntryHTML() {
    const total = TG.data.hot(10).length;
    if (!total) return '';
    return '<button class="tg-feedlink" type="button" data-action="feed" data-feed="hot">' +
      icon('i-trophy') + '<span>本周热榜 · ' + total + ' 篇</span>' + icon('i-chevron') + '</button>';
  }

  function discoverHTML() {
    const all = TG.data.all();
    if (!all.length) {
      return ui.empty({
        icon: 'i-bookmark',
        title: '今天的故事还没入库',
        desc: '下拉刷新',
        action: { label: '刷新', action: 'retry', id: 'discover' }
      });
    }
    const feed = currentFeed();
    const tabs = feedTabsHTML();

    if (feed === 'hot') {
      const hot = TG.data.hot(10);
      return tabs +
        '<section class="tg-sec tg-sec--rank">' +
          sectionHead('本周热榜', '共 ' + hot.length + ' 篇',
            '<span class="tg-sec__ico">' + icon('i-trophy') + '</span>' +
            '<span class="tg-sec__count">按评论</span>') +
          '<div class="tg-list" data-ref="rank">' + hot.map(function (item, i) {
            return ui.row.r(item, i);
          }).join('') + '</div>' +
          ui.endRow('榜单每 10 分钟按评论数重排') +
        '</section>';
    }

    if (feed === 'new') {
      const sort = TG.state.get('list.sort');
      return tabs +
        '<section class="tg-sec">' +
          sectionHead('最新', '全部 ' + all.length + ' 篇',
            '<button class="tg-sec__tool" type="button" data-action="sort" aria-label="切换排序">' +
            (sort === 'hot' ? '按热度' : '按时间') + ' ⇅</button>') +
          '<div class="tg-list" data-ref="latest"></div>' +
          ui.endRow('已经到底了 · 共 ' + all.length + ' 篇') +
        '</section>';
    }

    // 推荐：精选大卡 → 2 条帖子 → 今夜热评 → 榜单入口 → 其余帖子
    const timeline = TG.data.sorted('date');
    // 精选大卡优先用「有封面」的最新一篇（无封面的卡在首屏很空，降级为普通帖子）
    let heroIndex = 0;
    for (let i = 0; i < timeline.length; i += 1) {
      if (timeline[i].image) {
        heroIndex = i;
        break;
      }
    }
    const hero = timeline[heroIndex];
    const posts = timeline.slice(0, heroIndex).concat(timeline.slice(heroIndex + 1));
    const initial = Math.min(posts.length, FEED_POSTS);
    // 首批：2 条 + 热评 + 榜单入口 + 其余；剩下的交给空闲帧补齐
    feedState = { posts: posts, rendered: initial };
    const head = posts.slice(0, 2).map(postHTML).join('');
    const rest = posts.slice(2, initial).map(postHTML).join('');
    return tabs +
      (hero ? ui.row.hero(hero) : '') +
      '<div class="tg-feed" data-ref="feedList">' +
        head +
        hotCommentsHTML() +
        rankEntryHTML() +
        rest +
      '</div>' +
      (posts.length > initial
        ? '<div class="tg-feed" data-ref="feedMore"></div>'
        : '') +
      ui.endRow('已经到底了 · 共 ' + all.length + ' 篇');
  }

  /** 推荐流剩余条目按空闲帧分批补齐（与最新流同一套分页节奏）。 */
  function fillFeed(root) {
    const more = root.querySelector('[data-ref="feedMore"]');
    if (!more) return;
    const posts = feedState.posts;
    let rendered = feedState.rendered;
    const push = function () {
      if (!more.isConnected) return;
      const slice = posts.slice(rendered, rendered + BATCH);
      if (!slice.length) return;
      more.insertAdjacentHTML('beforeend', slice.map(postHTML).join(''));
      rendered += slice.length;
      if (rendered < posts.length) idle(push);
    };
    idle(push);
  }

  /** 当前流里点赞数按需取真值（登录后才有意义，未登录只显示「赞」）。 */
  function hydrateVotes(root) {
    const session = TG.state.get('session');
    if (!session || !session.ok || !TG.social || !TG.social.vote) return;
    const ids = Array.prototype.slice.call(root.querySelectorAll('.tg-post'))
      .slice(0, 3)
      .map(function (el) {
        return el.getAttribute('data-id');
      })
      .filter(Boolean);
    ids.reduce(function (chain, id) {
      return chain.then(function () {
        return TG.social.vote.get(id, false).then(function (entry) {
          const row = root.querySelector('.tg-post[data-id="' + id + '"]');
          if (!row || !entry) return;
          const label = row.querySelector('[data-ref="likeLabel"]');
          if (label) label.textContent = ui.feed.likeLabel({}, entry);
          const btn = row.querySelector('[data-action="like"]');
          if (btn) btn.classList.toggle('is-active', !!entry.isset_up);
        });
      });
    }, Promise.resolve());
  }

  /** 今夜热评：失败整块隐藏，绝不占位报错。 */
  function loadHotComments(root) {
    const slot = function () {
      const host = root.querySelector('[data-ref="feedList"]');
      if (!host) return;
      const old = host.querySelector('[data-ref="hotcmt"]');
      const html = hotCommentsHTML();
      if (old) {
        if (html) old.outerHTML = html;
        else old.remove();
        return;
      }
      if (!html) return;
      const link = host.querySelector('.tg-feedlink');
      if (link) link.insertAdjacentHTML('beforebegin', html);
      else host.insertAdjacentHTML('beforeend', html);
    };
    if (hotComments !== null) {
      slot();
      return;
    }
    if (!TG.social || !TG.social.feed) return;
    TG.social.feed.hotComments(2).then(function (list) {
      hotComments = Array.isArray(list) && list.length ? list : 'hidden';
      slot();
    }, function () {
      hotComments = 'hidden';
    });
  }

  /** 最新流：100 篇分批追加（首批 20 行同步，其余空闲帧补齐）。 */
  function fillLatest(root) {
    const list = root.querySelector('[data-ref="latest"]');
    if (!list) return;
    const items = TG.data.sorted(TG.state.get('list.sort'));
    let rendered = 0;
    const push = function () {
      if (!list.isConnected) return;
      const slice = items.slice(rendered, rendered + BATCH);
      if (!slice.length) return;
      list.insertAdjacentHTML('beforeend', slice.map(function (item) {
        return ui.row.c(item);
      }).join(''));
      rendered += slice.length;
      if (rendered < items.length) idle(push);
    };
    push();
  }

  function renderDiscover(root) {
    root.setAttribute('aria-busy', 'false');
    root.innerHTML = discoverHTML();
    const feed = currentFeed();
    if (feed === 'new') fillLatest(root);
    else if (feed === 'rec') {
      fillFeed(root);
      loadHotComments(root);
      hydrateVotes(root);
    }
  }

  /* ==========================================================================
   * 书库
   * ========================================================================== */

  function libraryHTML() {
    const cats = TG.data.categories();
    const months = TG.data.months();
    if (!months.length) {
      return ui.empty({
        icon: 'i-grid',
        title: '书库还没内容',
        desc: '内容同步后这里会按月归档',
        action: { label: '重新加载', action: 'retry', id: 'library' }
      });
    }
    const selected = TG.state.get('list.cat');
    const cells = cats.map(function (cat) {
      const disabled = cat.count === 0;
      return '<button class="tg-cat' + (selected === cat.name ? ' is-active' : '') + '"' +
        ' type="button" data-action="cat" data-name="' + esc(cat.name) + '"' +
        (disabled ? ' disabled aria-disabled="true"' : '') + '>' +
        '<span class="tg-cat__name">' + esc(cat.name) + '</span>' +
        '<span class="tg-cat__count">' + cat.count + ' 篇</span>' +
        '<span class="tg-cat__chev">' + icon('i-chevron') + '</span>' +
        '</button>';
    }).join('');

    const archive = months.map(function (month) {
      return '<div class="tg-month" data-month="' + esc(month.key) + '">' +
        esc(month.label) +
        '<span class="tg-month__count">' + month.items.length + ' 篇</span>' +
        '</div>' +
        '<div class="tg-list">' + month.items.map(function (item) {
          // 书库整屏在 display:none 时一次性 innerHTML 插入（mount() 先 render 后 activate）。
          // 真机 WebView 不会在容器转可见后重新计算 loading="lazy"，封面会永久空白
          // （发现页在可见容器里逐批追加所以正常）。书库封面改 eager，与发现页同源同口径。
          return ui.row.c(item, { eager: true });
        }).join('') + '</div>';
    }).join('');

    return '<section class="tg-sec tg-sec--cats">' +
        '<div class="tg-cats">' + cells + '</div>' +
      '</section>' +
      (selected ? '<div class="tg-filterbar">已选「' + esc(selected) + '」' +
        '<button class="tg-filterbar__clear" type="button" data-action="cat" data-name="">清除</button></div>' : '') +
      '<div class="tg-archive">' + archive + '</div>';
  }

  function renderLibrary(root) {
    root.innerHTML = libraryHTML();
  }

  /** 点击分类：选中 + 同页滚动到该分类首篇（不做独立结果页）。 */
  function onCat(el) {
    const name = el.getAttribute('data-name') || '';
    const root = screen('library');
    TG.state.set({ list: { cat: name || null } });
    if (!root) return;
    const cells = root.querySelectorAll('.tg-cat');
    for (let i = 0; i < cells.length; i += 1) {
      cells[i].classList.toggle('is-active', cells[i].getAttribute('data-name') === name);
    }
    if (!name) {
      const main = document.getElementById('mainScroll');
      if (main) main.scrollTo({ top: 0, behavior: REDUCE ? 'auto' : 'smooth' });
      return;
    }
    const target = root.querySelector('[data-cat*="' + name.replace(/"/g, '') + '"]');
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'start', behavior: REDUCE ? 'auto' : 'smooth' });
    }
  }

  /* ==========================================================================
   * 收藏
   * ========================================================================== */

  function segHTML() {
    const seg = TG.state.get('list.filter') === 'site' ? 'site' : 'local';
    const localCount = TG.data.savedArticles().length;
    return '<div class="tg-seg" role="tablist">' +
      '<button class="tg-seg__btn' + (seg === 'local' ? ' is-active' : '') + '" type="button" role="tab"' +
      ' data-action="seg" data-seg="local" aria-selected="' + (seg === 'local') + '">本地收藏 (' + localCount + ')</button>' +
      '<button class="tg-seg__btn' + (seg === 'site' ? ' is-active' : '') + '" type="button" role="tab"' +
      ' data-action="seg" data-seg="site" aria-selected="' + (seg === 'site') + '">站点收藏</button>' +
      '</div>';
  }

  function localSavedHTML() {
    const items = TG.data.savedArticles();
    if (!items.length) {
      return segHTML() + ui.empty({
        icon: 'i-bookmark',
        title: '还没有收藏',
        desc: '在阅读页点右上角书签，故事会存到这里',
        action: { label: '去发现', action: 'go-discover' }
      });
    }
    const sum = TG.data.savedSummary();
    const stat = '<div class="tg-savedstat">共 ' + sum.total + ' 篇 · 已读完 ' + sum.read +
      ' 篇（读完 ' + sum.pct + '%）</div>';
    const rows = items.map(function (item) {
      const p = TG.data.progress(item.id);
      return '<div class="tg-swipe" data-id="' + esc(item.id) + '">' +
        ui.row.d(item, { progress: p }) +
        '<button class="tg-swipe__del" type="button" data-action="unsave" data-id="' + esc(item.id) + '">移除</button>' +
        '</div>';
    }).join('');
    return segHTML() + stat + '<div class="tg-list" data-ref="savedList">' + rows + '</div>' +
      ui.endRow('共 ' + sum.total + ' 篇');
  }

  function siteSavedHTML() {
    const session = TG.state.get('session');
    if (!session.ok) {
      return segHTML() + ui.empty({
        icon: 'i-login',
        title: '登录后可查看网页端收藏',
        desc: '站点收藏与网页端是同一份数据',
        action: { label: '登录', action: 'login' }
      });
    }
    // T00/T03：关闭态逐字保留 3.3.9 原空壳（不回源、不写 site_saved、不显示同步条）。
    if (!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on())) {
      const cached = TG.store.get('site_saved', []) || [];
      const items = (Array.isArray(cached) ? cached : []).map(TG.data.byId).filter(Boolean);
      if (!items.length) {
        return segHTML() + ui.empty({
          icon: 'i-bookmark',
          title: '站点里还没有收藏',
          desc: '在网页端收藏的故事会出现在这里'
        });
      }
      const at = TG.store.get('site_saved_at', '');
      return segHTML() +
        '<div class="tg-savedstat">同步于 ' + esc(U.fmtHM(at) || '—') + '</div>' +
        '<div class="tg-list">' + items.map(function (item) {
          return ui.row.c(item);
        }).join('') + '</div>';
    }
    // 开启态：完整条目对象数组渲染 + 同步条 + 手动同步按钮。
    const rows = TG.sitefav && typeof TG.sitefav.cached === 'function' ? TG.sitefav.cached() : [];
    const at = TG.store.get('site_saved_at', '');
    const bar = '<div class="tg-sitefav__bar"><span>' +
      (at ? '同步于 ' + esc(U.fmtHM(at) || '—') : '尚未同步站点收藏') +
      '</span><button class="tg-sitefav__sync" type="button" data-action="site-saved-sync">同步</button></div>';
    if (!rows.length) {
      return segHTML() + bar + ui.empty({
        icon: 'i-bookmark',
        title: '站点里还没有收藏',
        desc: '在网页端收藏的故事会出现在这里'
      });
    }
    return segHTML() + bar + '<div class="tg-list">' +
      (TG.sitefav && typeof TG.sitefav.itemsHTML === 'function'
        ? TG.sitefav.itemsHTML(rows)
        : rows.map(function (item) { return ui.row.c(item); }).join('')) +
      '</div>';
  }

  /**
   * 进入站点收藏 Tab（且开关开启）时回源一次；关闭态完全不触碰 sitefav。
   * sitefav.sync 自带 5 分钟节流，失败读缓存且只在成功回源时重绘，避免循环。
   */
  function maybeSyncSiteSaved() {
    if (!(TG.addon && TG.addon.on())) return;
    if (TG.state.get('list.filter') !== 'site') return;
    if (!TG.sitefav || typeof TG.sitefav.sync !== 'function') return;
    TG.sitefav.sync().then(function (res) {
      if (res && res.ok && !res.cached && TG.state.get('list.filter') === 'site') {
        update('saved');
      }
    });
  }

  function renderSaved(root) {
    root.innerHTML = TG.state.get('list.filter') === 'site' ? siteSavedHTML() : localSavedHTML();
    bindSwipe(root);
    maybeSyncSiteSaved();
  }

  /** 收藏行左滑露出「移除」（触屏）；桌面端仍可长按？本轮只做滑动 + 直接移除按钮。 */
  function bindSwipe(root) {
    const list = root.querySelector('[data-ref="savedList"]');
    if (!list || list.getAttribute('data-swipe-bound') === '1') return;
    list.setAttribute('data-swipe-bound', '1');
    let wrap = null;
    let inner = null;
    let startX = 0;
    let startY = 0;
    let dragging = false;

    list.addEventListener('touchstart', function (ev) {
      const row = ev.target.closest && ev.target.closest('.tg-swipe');
      if (!row || !ev.touches.length) return;
      wrap = row;
      inner = row.querySelector('.tg-row');
      startX = ev.touches[0].clientX;
      startY = ev.touches[0].clientY;
      dragging = false;
      if (inner) inner.style.transition = 'none';
    }, { passive: true });

    list.addEventListener('touchmove', function (ev) {
      if (!wrap || !inner || !ev.touches.length) return;
      const dx = ev.touches[0].clientX - startX;
      const dy = ev.touches[0].clientY - startY;
      if (!dragging) {
        if (Math.abs(dx) < 8) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          wrap = null;
          inner = null;
          return;
        }
        dragging = true;
      }
      const base = wrap.classList.contains('is-open') ? -88 : 0;
      const x = Math.min(0, Math.max(-88, base + dx));
      inner.style.transform = 'translateX(' + x + 'px)';
    }, { passive: true });

    list.addEventListener('touchend', function () {
      if (!wrap || !inner) return;
      const match = /-?\d+(\.\d+)?/.exec(inner.style.transform || '');
      const x = match ? Number(match[0]) : 0;
      inner.style.transition = '';
      inner.style.transform = '';
      wrap.classList.toggle('is-open', x < -44);
      wrap = null;
      inner = null;
      dragging = false;
    }, { passive: true });
  }

  /* ==========================================================================
   * 路由 / 生命周期
   * ========================================================================== */

  function activate(tab) {
    // 必须遍历全部屏幕（含灵异圈）：此前写死四个 Tab，导致切到 circle 时
    // #screen-circle 永远拿不到 is-active，CSS `.tg-screen{display:none}` 让它
    // 始终隐藏——11 条动态其实已经渲染进 DOM，但用户看到的是一片空白。
    // 用 mounted 的键作唯一屏幕清单，新增 Tab 不会再漏。
    Object.keys(mounted).forEach(function (name) {
      const el = screen(name);
      if (!el) return;
      el.classList.toggle('is-active', name === tab);
    });
    // 封面补刷：真机 WebView 在 display:none 容器里发起的图片请求，容器转可见后
    // 不会自动重试。发现页「最新」与书库都依赖这条路径，补刷只针对 naturalWidth=0
    // 的真实封面（每张最多一次），已显示的图不动，不会产生闪烁或假图。
    const active = screen(tab);
    if (active && TG.ui && typeof TG.ui.refreshCovers === 'function') {
      window.requestAnimationFrame(function () {
        window.setTimeout(function () {
          if (!active.classList.contains('is-active')) return;
          TG.ui.refreshCovers(active);
          // 延迟二次检查：隐藏容器里的图在部分 WebView 上既不完成也不报错，
          // 此时 complete=false，需要强制补刷一次；每张图仍最多只补刷一次。
          window.setTimeout(function () {
            if (active.classList.contains('is-active')) TG.ui.refreshCovers(active, { force: true });
          }, 1500);
        }, 0);
      });
    }
  }

  function render(tab, root) {
    if (tab === 'discover') renderDiscover(root);
    else if (tab === 'library') renderLibrary(root);
    else if (tab === 'saved') renderSaved(root);
    // 拓展包隐藏屏：委托各模块，模块缺失时给诚实提示而不是白屏。
    else if (tab === 'guishi') {
      if (TG.guishi && typeof TG.guishi.renderHome === 'function') TG.guishi.renderHome(root);
      else root.innerHTML = ui.empty({ icon: 'i-bookmark', title: '鬼市暂不可用', desc: '请稍后重试' });
    } else if (tab === 'gold') {
      if (TG.gold && typeof TG.gold.renderHome === 'function') TG.gold.renderHome(root);
      else root.innerHTML = ui.empty({ icon: 'i-text', title: '积分暂不可用', desc: '请稍后重试' });
    } else if (tab === 'notices') {
      if (TG.notice && typeof TG.notice.renderNotices === 'function') TG.notice.renderNotices(root);
      else root.innerHTML = ui.empty({ icon: 'i-text', title: '公告暂不可用', desc: '请稍后重试' });
    }
    // FEATURES2：第二梯队 4 屏委托各自模块；模块缺失给诚实提示，绝不白屏。
    else if (tab === 'task') {
      if (TG.taskcenter && typeof TG.taskcenter.renderHome === 'function') TG.taskcenter.renderHome(root);
      else root.innerHTML = ui.empty({ icon: 'i-trophy', title: '任务中心暂不可用', desc: '请稍后重试' });
    } else if (tab === 'doc') {
      if (TG.document && typeof TG.document.renderHome === 'function') TG.document.renderHome(root);
      else root.innerHTML = ui.empty({ icon: 'i-text', title: '文档中心暂不可用', desc: '请稍后重试' });
    } else if (tab === 'ask') {
      if (TG.ask && typeof TG.ask.renderHome === 'function') TG.ask.renderHome(root);
      else root.innerHTML = ui.empty({ icon: 'i-chat', title: '问答频道暂不可用', desc: '请稍后重试' });
    } else if (tab === 'links') {
      if (TG.links && typeof TG.links.renderHome === 'function') TG.links.renderHome(root);
      else root.innerHTML = ui.empty({ icon: 'i-link', title: '友情链接暂不可用', desc: '请稍后重试' });
    } else if (tab === 'grayLab') {
      renderGrayLab(root);
    }
    // me 由 profile.js 负责
  }

  /**
   * TODOS T04 · 灰度实验室：展示本机 deviceId / 版本 / 各 flag 命中，
   * 进入时主动请求一次 GET /api/app/features（QA 可观察的受控请求）。
   * 纯展示，不发任何站点业务请求；关闭态不会被调用（mount 已二次门控）。
   */
  function renderGrayLab(root) {
    const snap = (TG.gray && typeof TG.gray.snapshot === 'function')
      ? TG.gray.snapshot()
      : { deviceId: '', version: '', versionCode: 0, flags: {}, source: 'none', fetchedAt: 0 };
    const flags = snap.flags && typeof snap.flags === 'object' ? snap.flags : {};
    const rows = Object.keys(flags).map(function (name) {
      return ui.row.t(name, flags[name] ? '命中' : '未命中');
    }).join('');
    root.innerHTML =
      '<section class="tg-sec">' +
        '<div class="tg-sec__head"><h2 class="tg-sec__title">灰度实验室</h2></div>' +
        '<div class="tg-sec__body">' +
          '<p class="tg-graylab__line">deviceId：' + esc(snap.deviceId) + '</p>' +
          '<p class="tg-graylab__line">版本：' + esc(snap.version) + '（' + esc(snap.versionCode) + '）</p>' +
          '<p class="tg-graylab__line">配置来源：' + esc(snap.source) + ' · ' + esc(snap.fetchedAt) + '</p>' +
          rows +
          '<p class="tg-graylab__line" data-ref="graylabStatus">正在刷新配置…</p>' +
        '</div>' +
      '</section>';
    if (TG.api && typeof TG.api.get === 'function') {
      TG.api.get('/api/app/features').then(function (env) {
        const status = root.querySelector('[data-ref="graylabStatus"]');
        if (!status) return;
        const body = env && env.data ? env.data : {};
        status.textContent = '配置已刷新：' + String(body.source || 'none');
      }).catch(function () {
        const status = root.querySelector('[data-ref="graylabStatus"]');
        if (status) status.textContent = '配置刷新失败（已按默认关继续）';
      });
    }
  }

  function mount(tab) {
    const root = screen(tab);
    if (!root) return;
    // 拓展路由二次门控：即使深链 / 事件绕过 app.go() 也不渲染、不发请求。
    if (ADDON_VIEWS.indexOf(tab) >= 0 &&
        !(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on())) return;
    // TODOS T04：灰度路由二次门控，关闭态不渲染、不发 /api/app/features 请求。
    if (TG.gate && TG.gate.GATED_ROUTES && TG.gate.GATED_ROUTES.indexOf(tab) >= 0 &&
        !(typeof TG.gate.on === 'function' && TG.gate.on(tab))) return;
    if (tab === 'me') {
      TG.profile.mount(root);
      mounted.me = true;
      activate(tab);
      return;
    }
    // 灵异圈：委托给 TG.circle 渲染（圈子列表 + 动态流）
    if (tab === 'circle') {
      TG.circle.mount(root);
      mounted.circle = true;
      activate(tab);
      return;
    }
    // 发帖整页：每次进入都重新挂载，保证回到页面时标题/正文是上次草稿状态
    // （草稿由 compose.js 自己保存在 state 里，不靠 DOM 存活）
    if (tab === 'compose') {
      TG.compose.mount(root);
      mounted.compose = true;
      activate(tab);
      return;
    }
    if (!mounted[tab]) {
      render(tab, root);
      mounted[tab] = true;
    }
    activate(tab);
  }

  /** 数据变化后重绘某 Tab（保持挂载标记）。 */
  function update(tab) {
    if (tab === 'me') {
      TG.profile.update();
      return;
    }
    // 灵异圈：刷新动态流
    if (tab === 'circle') {
      TG.circle.update();
      return;
    }
    const root = screen(tab);
    if (!root || !mounted[tab]) return;
    render(tab, root);
  }

  /** 强制重绘（重试按钮 / 数据源变化）。 */
  function remount(tab) {
    const target = tab || TG.state.get('tab');
    if (target === 'me') {
      TG.profile.mount(screen('me'));
      return;
    }
    mounted[target] = false;
    mount(target);
  }

  /* ---------------- data-action 处理 ---------------- */

  ui.on('retry', function (el) {
    const view = el.getAttribute('data-view') || el.getAttribute('data-id') || TG.state.get('tab');
    const root = screen(view);
    if (root) root.innerHTML = ui.skeleton(view);
    U.raf(function () {
      remount(view);
    });
  });

  ui.on('sort', function () {
    const next = TG.state.get('list.sort') === 'hot' ? 'date' : 'hot';
    TG.state.set({ list: { sort: next } });
    update('discover');
    TG.toast(next === 'hot' ? '已按热度排序' : '已按时间排序');
  });

  ui.on('feed', function (el) {
    const feed = el.getAttribute('data-feed') || 'rec';
    TG.state.set({ list: { feed: feed } });
    update('discover');
    const main = document.getElementById('mainScroll');
    if (main) main.scrollTo({ top: 0, behavior: REDUCE ? 'auto' : 'smooth' });
  });

  ui.on('share', function (el) {
    const id = el.getAttribute('data-id');
    const article = TG.data.byId(id);
    if (!article) return;
    const url = article.url || ('https://www.talkghost.com/' + id + '.html');
    if (navigator.share) {
      navigator.share({ title: article.title, url: url }).catch(function () {
        /* 用户取消，静默 */
      });
      return;
    }
    const done = function () {
      TG.toast('链接已复制，去粘贴给朋友');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, function () {
        TG.toast('复制失败，可长按标题手动复制');
      });
      return;
    }
    TG.toast('链接：' + url);
  });

  ui.on('cat', onCat);

  ui.on('seg', function (el) {
    const seg = el.getAttribute('data-seg') === 'site' ? 'site' : 'local';
    TG.state.set({ list: { filter: seg } });
    update('saved');
  });

  ui.on('unsave', function (el) {
    const id = el.getAttribute('data-id');
    if (!id) return;
    const saved = TG.data.toggleSaved(id);
    update('saved');
    // 同步信息流 / 阅读页的同 id 收藏按钮，避免移除后其它页面仍是红色
    TG.bus.emit('tg:bookmarks', { id: id, saved: saved });
    TG.toast(saved ? '已收藏' : '已取消收藏');
  });

  ui.on('go-discover', function () {
    TG.bus.emit('tg:tab', 'discover');
  });

  // 收藏变化时刷新收藏页（阅读页书签按钮触发）
  TG.bus.on('tg:bookmarks', function () {
    if (mounted.saved) update('saved');
  });

  TG.views = {
    mount: mount,
    update: update,
    remount: remount,
    activate: activate,
    isMounted: function (tab) {
      return !!mounted[tab];
    }
  };
})(window.TG = window.TG || {});
