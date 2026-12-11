/**
 * splash.js — 启动开屏：水墨粒子动画 + 站名字标 + 后台网站信息自动同步。
 *
 * 对外：
 *   TG.splash.show([done])   显示开屏；后台自动同步网站信息，完成后回调
 *   TG.splash.progress()     当前内部进度 0–100（仅状态，不再渲染进度条）
 *   TG.splash.isDone()       是否已结束
 *
 * 组成：
 *   - 开屏：水墨粒子太极图 + 官网红色字标；不展示进度条、进度文案与使用注意事项
 *   - 同步：探测 / 文章 / 灵异圈 / 资料 / 签到逐项推进，进度只记入内部状态
 *   - 同步进行中：串行执行同步任务，单项失败降级跳过，绝不阻塞进入主界面
 *
 * 实现要点：
 *   - 开屏层为纯展示层，不进覆盖层栈，不参与物理返回键与 history
 *   - 同步任务只调真实接口（/api/call 透传站点），App 不本地伪造数据
 *   - 同步完成后粒子进入消散段，动画交棒给主界面；12 秒兜底强制收尾
 */
(function (TG) {
  'use strict';

  const U = TG.util;

  /* ==========================================================================
   * 开屏 HTML（水墨粒子动画 + 站名字标；无进度条、注意事项与状态文案）
   * ========================================================================== */

  function html() {
    return [
      '<canvas class="tg-splash__ink" id="splashInk" aria-label="水墨粒子开屏动画"></canvas>',
      '<div class="tg-splash__wm" id="splashWm" aria-hidden="true"></div>'
    ].join('');
  }

  /* ==========================================================================
   * DOM 与进度控制
   * ========================================================================== */

  let pct = 0;
  let ended = false;
  let forceTimer = 0;
  let onDone = null;

  function root() {
    return document.getElementById('splash');
  }

  /** 渲染开屏内容（每次 show 重建，保证动画从头播放）。 */
  function render() {
    const el = root();
    if (!el) return;
    el.innerHTML = html();
    // splash-v1 开屏：粒子螺旋聚合成太极图 → 官网红色字标 → 消散
    if (TG.splashInk && typeof TG.splashInk.start === 'function') {
      TG.splashInk.start(el.querySelector('#splashInk'), el.querySelector('#splashWm'));
      // QA 定帧：?at=1800 或 ?shot=taiji，截图验收用，正常用户不会带这些参数
      const q = new URLSearchParams(window.location.search);
      const at = q.get('at');
      const shot = q.get('shot');
      if (at !== null || shot !== null) {
        const preset = { gather: 800, settle: 1800, taiji: 3400, dissolve: 5400, done: 6000 };
        const ms = at !== null ? Number(at) : (preset[shot] || 3400);
        TG.splashInk.frame(ms);
      }
    }
  }

  /**
   * 推进内部进度状态：TG.splash.progress() 仍返回 0–100。
   * v3.1.1 起开屏不再渲染进度条 DOM，这里只保留状态机。
   */
  function bump(n) {
    pct = Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
  }

  /**
   * 同步状态钩子：状态机照常逐步调用，开屏不展示状态文案。
   * @param {string} text 当前同步步骤描述（保留供调试/后续扩展）
   */
  function status(text) {
    void text;
  }

  /* ==========================================================================
   * 收尾：进度 100% → 淡出 → 回调
   * ========================================================================== */

  function finish() {
    if (ended) return;
    ended = true;
    clearTimeout(forceTimer);
    bump(100);
    status('同步完成，即将进入…');
    function close() {
      const el = root();
      if (el) {
        el.classList.remove('is-open');
        el.classList.add('is-leaving');
      }
      TG.bus.emit('tg:splash-done', { at: Date.now() });
      setTimeout(function () {
        const node = root();
        if (node) {
          node.classList.remove('is-leaving');
          node.hidden = true;
        }
        document.body.classList.remove('splash-active');
        if (typeof onDone === 'function') {
          try {
            onDone();
          } catch (err) {
            console.error('[TG.splash] done', err);
          }
        }
      }, 280);
    }

    // 同步完成后才让粒子进入消散段；动画消失即交棒给主界面
    if (TG.splashInk && typeof TG.splashInk.stop === 'function') {
      TG.splashInk.stop(close);
    } else {
      setTimeout(close, 420);
    }
  }

  /* ==========================================================================
   * 同步任务（开屏动画进行中在后台自动同步网站里的信息）
   * ========================================================================== */

  /** 包装任务执行：返回值统一成 Promise，同步方法异常不抛出。 */
  function ensurePromise(fn) {
    try {
      const r = fn();
      if (r && typeof r.then === 'function') return r;
    } catch (err) {
      console.warn('[TG.splash] 任务异常', err);
    }
    return Promise.resolve();
  }

  /**
   * 串行执行同步任务队列。
   * 单项失败 / 跳过不阻塞：无论结果如何都推进进度并继续下一任务。
   * @param {Array<{pct:number, label:string, run:Function}>} steps
   */
  function exec(steps) {
    let idx = 0;

    function next() {
      if (idx >= steps.length) {
        finish();
        return;
      }
      const step = steps[idx];
      idx += 1;
      bump(step.pct);
      status(step.label);
      const r = ensurePromise(function () {
        return step.run();
      });
      Promise.resolve(r).then(function () {
        next();
      }).catch(function () {
        next();
      });
    }

    next();
  }

  /** 同步任务定义：探测 → 文章 → 灵异圈 → 资料 → 签到 → 收尾。 */
  function steps() {
    return [
      {
        pct: 8,
        label: '正在探测本机服务…',
        run: function () {
          return ensurePromise(function () {
            return TG.env.probe();
          });
        }
      },
      {
        pct: 26,
        label: '正在同步网站文章…',
        run: function () {
          return ensurePromise(function () {
            return TG.data.sync(true);
          });
        }
      },
      {
        pct: 46,
        label: '正在预热灵异圈…',
        run: function () {
          // 登录态下预热圈子列表；匿名访问失败自动跳过，不阻塞
          return ensurePromise(function () {
            return TG.api.call('getAllCircleData', { tag: '', paged: 1 });
          });
        }
      },
      {
        pct: 66,
        label: '正在同步个人资料…',
        run: function () {
          const session = TG.state.get('session');
          if (!session || !session.ok || !TG.profile || typeof TG.profile.refresh !== 'function') {
            return Promise.resolve();
          }
          return ensurePromise(function () {
            return TG.profile.refresh();
          });
        }
      },
      {
        pct: 82,
        label: '正在同步签到数据…',
        run: function () {
          const session = TG.state.get('session');
          if (!session || !session.ok || !TG.social || !TG.social.mission ||
            typeof TG.social.mission.refresh !== 'function') {
            return Promise.resolve();
          }
          return ensurePromise(function () {
            return TG.social.mission.refresh(true);
          });
        }
      },
      {
        pct: 94,
        label: '同步完成，即将进入…',
        run: function () {
          return Promise.resolve();
        }
      }
    ];
  }

  /* ==========================================================================
   * 对外
   * ========================================================================== */

  /**
   * 显示开屏：水墨动画 + 站名字标 + 后台自动同步网站信息（不展示进度与注意事项）。
   * 同一次会话只播放一次（splash-active 期间重复调用直接返回）。
   * @param {Function} [done] 收尾回调
   */
  function show(done) {
    const el = root();
    if (!el) return;
    if (document.body.classList.contains('splash-active')) return;

    onDone = typeof done === 'function' ? done : null;
    el.hidden = false;
    render();
    document.body.classList.add('splash-active');
    // 强制重排后再打开，保证进入动画从头播放
    U.raf(function () {
      el.classList.add('is-open');
    });

    pct = 0;
    ended = false;
    bump(0);
    status('正在启动…');

    // 12 秒兜底：同步任务卡死时强制收尾，App 永远能进入主界面
    forceTimer = setTimeout(finish, 12000);

    exec(steps());
  }

  TG.splash = {
    show: show,
    progress: function () {
      return pct;
    },
    isDone: function () {
      return ended;
    }
  };
})(window.TG = window.TG || {});
