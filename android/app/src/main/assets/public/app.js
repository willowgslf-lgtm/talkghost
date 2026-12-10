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

  const TABS = ['discover', 'library', 'saved', 'me', 'circle'];

  /**
   * 发帖入口从右下角悬浮按钮改为顶栏动作（三个理由）：
   *   1. 悬浮按钮在小屏上压住设置项 / 列表行 / 右侧 tab 标签，用户反馈遮挡；
   *   2. 顶栏 44px 的 tg-iconbtn 已有触控尺寸与统一视觉，不需要额外浮层；
   *   3. 各 Tab 结构一致，"发帖"始终在右上角同一位置，查找成本更低。
   * data-action="post-open" 由 js/post.js 的全局委托处理，无需新增绑定。
   */
  const POST_ACTION = { icon: 'i-text', action: 'post-open', label: '发帖' };
  const TOPBAR = {
    discover: { mode: 'brand', title: '中国灵异网', actions: [{ icon: 'i-search', action: 'open-search', label: '搜索' }, POST_ACTION] },
    library: { mode: 'title', title: '书库', actions: [{ icon: 'i-search', action: 'open-search', label: '搜索' }, POST_ACTION] },
    saved: { mode: 'title', title: '收藏', actions: [POST_ACTION] },
    me: { mode: 'title', title: '我的', actions: [{ icon: 'i-more', action: 'about', label: '更多' }, POST_ACTION] },
    circle: { mode: 'title', title: '灵异圈', actions: [{ icon: 'i-send', action: 'circle-post', label: '发动态' }, POST_ACTION] }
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
  function go(tab) {
    const next = TABS.indexOf(tab) >= 0 ? tab : 'discover';
    TG.state.set({ tab: next });
    TG.views.mount(next);
    TG.ui.tabbar(next);
    TG.ui.topbar(TOPBAR[next]);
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
    const missing = TG.boot.missing();
    if (missing.length) {
      fatal(missing);
      return;
    }

    const q = params();
    TG.prefs.load();
    const wantTheme = q && q.get('theme');
    if (wantTheme === 'light' || wantTheme === 'dark') TG.prefs.save({ theme: wantTheme });
    else TG.prefs.apply();

    const demo = q && q.get('demo');
    if (demo) TG.demo.apply(demo);

    bind();
    // 能力探测不阻塞首屏，但要尽早发起：播放器等它决定 edge / system
    const probing = TG.env.probe();
    const wantTab = q && q.get('tab');
    go(TABS.indexOf(wantTab || '') >= 0 ? wantTab : 'discover');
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
