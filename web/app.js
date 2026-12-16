/**
 * app.js — 入口（≤220 行，禁止写业务）。
 *
 * 顺序：完整性校验 → 全局委托 → 偏好/深链 → 首 Tab 渲染 → 环境探测 → 静默同步。
 * 深链：?tab=discover|library|saved|me & ?article=<id> & ?theme=light|dark
 *       & ?demo=mission|mission-unknown|offline
 *       & ?player=1（调试：连同 article 直接打开全屏播放器）
 *       & ?mini=1（调试：播放器打开但不进全屏，只看迷你条）
 *       & ?sheet=voice|timer|rate（调试：直接打开播放器内的 sheet）
 */
(function (TG) {
  'use strict';

  // v4.2：底栏五格 = 发现 / 书库 / 灵异圈 / 发帖 / 我的。
  // compose 是独立整页，收藏页保留但入口收进「我的 → 站点收藏」。
  const TABS = ['discover', 'library', 'circle', 'compose', 'me'];
  const TOPBAR = {
    discover: { mode: 'brand', title: '中国灵异网', actions: [{ icon: 'i-search', action: 'open-search', label: '搜索' }] },
    library: { mode: 'title', title: '书库', actions: [{ icon: 'i-search', action: 'open-search', label: '搜索' }] },
    saved: { mode: 'title', title: '收藏', actions: [] },
    me: { mode: 'title', title: '我的', actions: [{ icon: 'i-more', action: 'about', label: '更多' }] },
    circle: { mode: 'brand', title: '灵异圈', actions: [{ icon: 'i-search', action: 'open-search', label: '搜索' }] },
    // 全站唯一的发帖入口的顶栏标题 + 蓝色发布按钮（文案按钮，非图标）
    compose: { mode: 'title', title: '发帖', actions: [{ text: '发布', action: 'compose-publish', label: '发布' }] },
    // T00/T04：拓展包隐藏屏，仅在 TG.addon.on() 时可达（门控见 go()）
    guishi: { mode: 'title', title: '鬼市', actions: [] },
    gold: { mode: 'title', title: '积分', actions: [] },
    notices: { mode: 'title', title: '站点公告', actions: [] },
    // FEATURES2：第二梯队 4 个隐藏屏，仅在 TG.addon.on() 时可达（门控见 go()）。
    task: { mode: 'title', title: '任务中心', actions: [] },
    doc: { mode: 'title', title: '文档中心', actions: [] },
    ask: { mode: 'title', title: '问答频道', actions: [] },
    links: { mode: 'title', title: '友情链接', actions: [] },
    // TODOS T04：灰度实验室隐藏屏，默认无入口，仅 TG.gate.on('grayLab') 可达
    grayLab: { mode: 'title', title: '灰度实验室', actions: [] }
  };

  /** @returns {URLSearchParams|null} */
  function params() {
    try {
      return new URLSearchParams(window.location.search);
    } catch (err) {
      return null;
    }
  }

  /** 顶栏下 32px 细条：离线 / 代理未启动。 */
  function syncNotice() {
    const boot = TG.state.get('boot');
    if (!TG.env.online()) {
      TG.ui.setNotice('离线模式 · 仅显示缓存内容', 'warn');
      return;
    }
    if (boot.type === 'offline') {
      TG.ui.setNotice('本地服务未启动 · 仅离线阅读', 'warn');
      return;
    }
    TG.ui.setNotice('');
  }

  /**
   * 切换 Tab（平级，不保留返回栈）。
   * @param {string} tab
   */
  // saved 不是底栏格，但仍是合法路由（「我的 → 站点收藏」跳进来）。
  // guishi/gold/notices 是拓展包隐藏路由，关闭态按未知路由回落 discover。
  const ROUTES = TABS.concat(['saved', 'guishi', 'gold', 'notices', 'task', 'doc', 'ask', 'links', 'grayLab']);
  const ADDON_ROUTES = ['guishi', 'gold', 'notices', 'task', 'doc', 'ask', 'links'];
  /** TODOS T04：灰度门控路由；深链 / 直接 go() 同样拦住（渲染 / 请求 / 路由三层）。 */
  const GRAY_ROUTES = (TG.gate && Array.isArray(TG.gate.GATED_ROUTES))
    ? TG.gate.GATED_ROUTES : ['grayLab'];

  function go(tab) {
    let next = ROUTES.indexOf(tab) >= 0 ? tab : 'discover';
    if (ADDON_ROUTES.indexOf(next) >= 0 && !(TG.addon && TG.addon.on())) next = 'discover';
    if (GRAY_ROUTES.indexOf(next) >= 0 &&
        !(TG.gate && typeof TG.gate.on === 'function' && TG.gate.on(next))) next = 'discover';
    const prev = TG.state.get('tab');
    if (next === 'compose' && prev !== 'compose') TG.state.set({ composeReturn: prev || 'circle' });
    TG.state.set({ tab: next });
    TG.views.mount(next);
    // 切回灵异圈必须走 update() 的 60 秒静默回源；mount() 只负责首屏/登录引导。
    // 发帖成功置顶时 prependTopic 会占住节流窗口，不会被这次回源冲掉。
    if (next === 'circle') TG.views.update('circle');
    TG.ui.tabbar(next);
    TG.ui.topbar(TOPBAR[next]);
    // 发帖页画布要铺满主滚动区（其余 Tab 沿用 v2 的 16px 底部留白）
    const appEl = document.getElementById('app');
    if (appEl) {
      appEl.classList.toggle('is-compose', next === 'compose');
      appEl.classList.toggle('is-circle', next === 'circle');
    }
    const main = document.getElementById('mainScroll');
    if (main) main.scrollTop = 0;
  }

  /** 模块缺失时给可读提示，而不是白屏。 */
  function fatal(missing) {
    const root = document.getElementById('screen-discover');
    if (!root) return;
    root.innerHTML = TG.ui.empty({
      icon: 'i-refresh',
      title: '前端资源不完整，请强刷',
      desc: '缺少模块：' + missing.join('、')
    });
  }

  /** 全局委托与总线订阅（只做导航与状态同步，不含业务）。 */
  function bind() {
    TG.ui.on('tab', function (el) {
      TG.bus.emit('tg:tab', el.getAttribute('data-tab'));
    });
    TG.ui.on('open-reader', function (el) {
      // 搜索层 z-index(60) 高于阅读层(20)：从搜索结果打开文章时若不清掉搜索层，
      // 阅读页虽然 push 成功却被搜索层完全盖住，用户体感就是「搜到了点不开」。
      const top = TG.ui.stack.top();
      if (top && top.name === 'search') TG.ui.stack.pop();
      TG.reader.open(el.getAttribute('data-id'));
    });
    TG.ui.on('close', function (el) {
      const name = el.getAttribute('data-layer');
      const top = TG.ui.stack.top();
      if (top && (!name || top.name === name)) TG.ui.stack.pop();
    });
    TG.ui.on('noop', function () {});

    // 灵异圈事件委托（mount 前先绑定，切到该 Tab 即可用）
    if (TG.circle && typeof TG.circle.bind === 'function') TG.circle.bind();

    TG.bus.on('tg:tab', go);
    TG.bus.on('tg:open-article', function (payload) {
      TG.reader.open(payload && payload.id);
    });
    TG.bus.on('tg:session', function (session) {
      syncNotice();
      const tab = TG.state.get('tab');
      if (session && session.ok && TG.social) {
        // 登录成功后一次性刷新签到/积分（PRD §6.4 时机 6）
        TG.social.mission.refresh(true).then(function () {
          if (TG.state.get('tab') === 'me') TG.profile.update();
        });
      }
      if (tab === 'me') TG.profile.update();
      else if (tab === 'saved' && TG.views.isMounted('saved')) TG.views.update('saved');
      // 冷启动时 probe 可能慢于用户点「灵异圈」：那时 mount 只渲染了登录引导，
      // 登录态到达后必须补拉动态流，否则一直卡在「登录后浏览灵异圈」。
      else if (tab === 'circle' && TG.views.isMounted('circle')) TG.views.update('circle');
    });
    // 会话过期/失效：静默转未登录 + 一次 toast + 清本地登录痕迹
    TG.bus.on('tg:auth-lost', function () {
      const session = TG.state.get('session');
      if (!session || !session.ok) return;
      TG.session.forget();
      syncNotice();
      const tab = TG.state.get('tab');
      if (tab === 'me') TG.profile.update();
      else if (tab === 'saved' && TG.views.isMounted('saved')) TG.views.update('saved');
      // 冷启动时 probe 可能慢于用户点「灵异圈」：那时 mount 只渲染了登录引导，
      // 登录态到达后必须补拉动态流，否则一直卡在「登录后浏览灵异圈」。
      else if (tab === 'circle' && TG.views.isMounted('circle')) TG.views.update('circle');
      TG.toast('登录已过期，请重新登录', 'warn');
    });

    TG.bus.on('tg:mission', function () {
      if (TG.state.get('tab') === 'me') TG.profile.update();
    });

    // T00：拓展包切换即时重绘。关闭瞬间若停在拓展页 → 回落 discover 并收起搜索层，
    // 杜绝「功能已关但界面还停在其内部」的残留；缓存数据保留不删。
    const onAddonChange = function (payload) {
      const tab = TG.state.get('tab');
      const enabled = !!(payload && payload.enabled);
      if (!enabled) {
        if (ADDON_ROUTES.indexOf(tab) >= 0) go('discover');
        const top = TG.ui.stack.top();
        if (top && top.name === 'search') TG.ui.stack.pop();
      }
      if (tab === 'me' && TG.profile && typeof TG.profile.update === 'function') TG.profile.update();
      if (tab === 'saved' && TG.views && typeof TG.views.isMounted === 'function' &&
          TG.views.isMounted('saved')) TG.views.update('saved');
      // 关闭时清空拓展屏的挂载标记（不删缓存数据）；重开后再进入会重新渲染。
      if (TG.views && typeof TG.views.remount === 'function') {
        ADDON_ROUTES.forEach(function (name) {
          if (TG.views.isMounted(name)) TG.views.remount(name);
        });
      }
    };
    if (TG.addon && typeof TG.state.sub === 'function') TG.state.sub('addon', onAddonChange);

    // TODOS T04：灰度命中变化即时重绘「我的」入口；关闭瞬间若停在灰度屏 → 回落 discover。
    if (TG.gray && typeof TG.bus.on === 'function') {
      TG.bus.on('tg:gray', function () {
        const tab = TG.state.get('tab');
        if (GRAY_ROUTES.indexOf(tab) >= 0 &&
            !(TG.gate && typeof TG.gate.on === 'function' && TG.gate.on(tab))) go('discover');
        if (tab === 'me' && TG.profile && typeof TG.profile.update === 'function') TG.profile.update();
      });
    }

    // 遮罩点击关闭 sheet / auth
    document.addEventListener('click', function (ev) {
      const target = ev.target;
      if (!target || !target.classList) return;
      if (!target.classList.contains('tg-layer')) return;
      if (!target.classList.contains('tg-layer--sheet') && !target.classList.contains('tg-layer--auth')) return;
      const top = TG.ui.stack.top();
      if (top && (top.name === 'sheet' || top.name === 'auth')) TG.ui.stack.pop();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (TG.social && TG.social.mission) TG.social.mission.maybeRefresh();
    });

    window.addEventListener('online', function () {
      TG.state.set({ network: { online: TG.env.online(), proxy: TG.env.proxyOk } });
      syncNotice();
      TG.env.probe().then(function () {
        TG.toast('已恢复联网');
      });
    });
    window.addEventListener('offline', function () {
      TG.state.set({ network: { online: false, proxy: TG.env.proxyOk } });
      syncNotice();
      TG.toast('已进入离线模式', 'warn');
    });
  }

  function boot() {
    TG.ui.init();
    if (TG.diag && typeof TG.diag.init === 'function') TG.diag.init();
    const missing = TG.boot.missing();
    if (missing.length) {
      fatal(missing);
      return;
    }

    const q = params();
    TG.prefs.load();
    // T00：首屏渲染前装载开关，杜绝入口闪现；关闭态与 3.3.9 逐字一致。
    if (TG.addon && typeof TG.addon.load === 'function') TG.addon.load();
    // TODOS T04：灰度配置不阻塞渲染；拉取失败时 TG.gray 内部吞掉并默认全关。
    if (TG.gray && typeof TG.gray.load === 'function') TG.gray.load();
    const wantTheme = q && q.get('theme');
    if (wantTheme === 'light' || wantTheme === 'dark') TG.prefs.save({ theme: wantTheme });
    else TG.prefs.apply();

    const demo = q && q.get('demo');
    if (demo) TG.demo.apply(demo);

    bind();
    // 能力探测不阻塞首屏，但要尽早发起：播放器等它决定 edge / system
    const probing = TG.env.probe();
    const wantTab = q && q.get('tab');
    go(ROUTES.indexOf(wantTab || '') >= 0 ? wantTab : 'discover');
    syncNotice();

    // 开屏：首 Tab 渲染完成后显示日漫风格开屏，进度条进行中自动同步网站信息
    if (TG.splash && typeof TG.splash.show === 'function') TG.splash.show();

    const wantFeed = q && q.get('feed');
    if (wantFeed === 'rec' || wantFeed === 'new' || wantFeed === 'hot') {
      TG.state.set({ list: { feed: wantFeed } });
      TG.views.remount('discover');
    }

    const article = q && q.get('article');
    const miniOnly = !!(q && q.get('mini') === '1');
    // ?mini=1 是 QA 深链：只看迷你条（不自动打开阅读页，迷你条在层 10 会被阅读页遮住）
    if (article && !miniOnly) TG.reader.open(article);

    // 调试深链：?player=1 / ?mini=1 / ?sheet=voice|timer|rate（不影响正常入口）
    const wantPlayer = q && (q.get('player') === '1' || miniOnly);
    if (article && wantPlayer) {
      // 调试入口只开面板，不自动出声（出声只能由用户点「播放/收听」触发）
      TG.player.open(article, { autoplay: false, panel: !miniOnly });
      if (miniOnly) TG.player.closePanel();
      const sheet = q.get('sheet');
      if (sheet) {
        setTimeout(function () {
          TG.player.openSheet(sheet);
        }, 120);
      }
      // QA 用：pseek=0.5 跳段、pmin=0.05 定时（分钟，可小于 1 用于快速验证）
      const seek = q.get('pseek');
      if (seek !== null && seek !== '') {
        setTimeout(function () {
          TG.player.seekRatio(Number(seek));
        }, 260);
      }
      const minutes = q.get('pmin');
      if (minutes !== null && minutes !== '') {
        setTimeout(function () {
          TG.player.setTimer('min', Number(minutes));
        }, 300);
      }
    }

    // 评论深链（QA/推送落地页）：?article=<id>&comments=1
    if (article && q.get('comments') === '1') {
      setTimeout(function () {
        TG.social.comments.open(article);
      }, 160);
    }

    if (TG.update && typeof TG.update.init === 'function') TG.update.init();

    // 调试深链：?login=1 直接打开登录面板（走查 30 天免登录文案用）
    if (q && q.get('login') === '1') {
      setTimeout(function () {
        TG.overlays.auth.open({ reason: '' });
      }, 120);
    }

    // 能力探测结果落地：细条 + 当前 Tab 数据回填 + 静默同步
    probing.then(function () {
      syncNotice();
      if (TG.state.get('tab') === 'me' || TG.state.get('tab') === 'saved') {
        TG.views.update(TG.state.get('tab'));
      }
      TG.data.sync(false).then(function (res) {
        if (!res || !res.ok || !res.count) return;
        TG.views.update('discover');
        if (TG.views.isMounted('library')) TG.views.update('library');
        TG.toast('已同步 ' + res.count + ' 篇新内容');
      });
    });
  }

  TG.app = { go: go, boot: boot };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window.TG = window.TG || {});
