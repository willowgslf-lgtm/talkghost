/**
 * taskcenter.js — 任务中心（FEATURES2 / R1，拓展包门控）。
 *
 * 数据源（架构师实测 Q1）：POST b2/v1/getTaskData {}（需登录）
 *   → {task:{<key>:{name,times,icon,credit,url,finish}}, task_user:{...}}
 *   · 完成状态字段 = finish；done = Number(finish) >= Number(times)
 *   · credit 可能是范围串（如 "5~20"）→ 原样展示，绝不 parse 成数字
 *   · url 三种情况：真实站内/站外 URL、空串、javascript:void(0)；后两者不跳转
 *   · 没有领取接口，积分由站点自动发放 → 本模块纯只读，不碰签到/积分基线
 *
 * 硬约束：关闭态零入口零请求；未登录显示引导且不请求；安全文本走 TG.normalize，
 * 渲染一律 esc()/textContent，禁止 innerHTML 裸奔站点内容；独立类名 .tg-task*。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const icon = U.icon;
  const ui = TG.ui;
  const N = TG.normalize;

  const TTL = 60 * 1000;
  const GROUPS = [
    { key: 'task', name: '日常任务' },
    { key: 'task_user', name: '用户专属任务' }
  ];
  /** 站点 icon 是 B2 字体 class（App 无对应字体）→ 映射到已有 sprite，未命中用通用图标。 */
  const ICON_MAP = {
    'b2-write': 'i-text',
    'b2-guanzhu': 'i-user',
    'b2-qiandao-kaoqindaqia': 'i-spark',
    'b2-pinglun': 'i-chat',
    'b2-fabu': 'i-text',
    'b2-share': 'i-share',
    'b2-dianzan': 'i-like'
  };

  let lastMeta = { ok: false, cached: false, message: '', gated: false, auth: false };

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  /** 关闭态短路：返回已 resolve 的空结果，不发请求。 */
  function gated(fallback) {
    if (on() && TG.api && typeof TG.api.call === 'function') return null;
    lastMeta = { ok: false, cached: false, message: '', gated: true, auth: false };
    return Promise.resolve(Object.assign({ ok: false, gated: true }, fallback || {}));
  }

  /** 严格数字：非法/空值回退默认值，不用 NaN 参与完成判定。 */
  function finiteNumber(value, fallbackValue) {
    const n = Number(value);
    return isFinite(n) ? n : fallbackValue;
  }

  function iconFor(rawIcon) {
    const key = String(rawIcon == null ? '' : rawIcon).trim();
    return icon(Object.prototype.hasOwnProperty.call(ICON_MAP, key) ? ICON_MAP[key] : 'i-spark');
  }

  /**
   * 单条任务归一。
   * @param {Object} raw 站点原始任务（调用方合入 _key 保留对象键名）
   * @param {string} group 分组 key（task / task_user）
   * @returns {{key:string,group:string,name:string,times:number,finish:number,credit:string,icon:string,url:string,done:boolean}}
   */
  function normalizeTask(raw, group) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const times = Math.max(1, finiteNumber(r.times, 1));
    const finish = Math.max(0, finiteNumber(r.finish, 0));
    return {
      key: String(r._key == null ? '' : r._key),
      group: String(group || ''),
      name: N.safeText(r.name || r.title),
      times: times,
      finish: finish,
      credit: N.safeText(r.credit) || '—',
      icon: String(r.icon || ''),
      // allowExternal：任务 url 可能是站外真实地址；javascript:/data:/空一律被 safeUrl 拒绝。
      url: N.safeUrl(r.url || r.href || '', { allowExternal: true }),
      done: finish >= times
    };
  }

  /** 进度文案：已完成显示「已完成」，否则「finish/times」。 */
  function finishRatio(task) {
    const t = task || {};
    if (t.done) return '已完成';
    return (Number(t.finish) || 0) + '/' + (Number(t.times) || 1);
  }

  /** 把站点两组任务拼成有序分组数组。 */
  function buildGroups(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    return GROUPS.map(function (def) {
      const bucket = src[def.key];
      const items = [];
      if (bucket && typeof bucket === 'object') {
        Object.keys(bucket).forEach(function (key) {
          const raw = bucket[key];
          if (!raw || typeof raw !== 'object') return;
          const item = normalizeTask(Object.assign({ _key: key }, raw), def.key);
          if (item.name) items.push(item);
        });
      }
      // 空分组不渲染：避免「用户专属任务」空标题 + 空列表占屏（诚实空态由整体空态承担）。
      return items.length ? { key: def.key, name: def.name, items: items } : null;
    }).filter(Boolean);
  }

  /**
   * 读取任务数据。
   * @returns {Promise<Array>} 成功返回 TaskGroup[]；关闭/未登录/失败返回 []（诚实空态）
   */
  function data() {
    const blocked = gated({ groups: [] });
    if (blocked) return blocked.then(function () { return []; });

    const session = TG.state.get('session') || {};
    if (!session.ok) {
      lastMeta = { ok: false, cached: false, message: '请先登录查看任务', gated: false, auth: true };
      return Promise.resolve([]);
    }

    const box = TG.store.get('task_data', null);
    const cached = box && Array.isArray(box.value) ? box.value : [];
    return TG.api.call('getTaskData', {}).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('task data');
      const groups = buildGroups(env.data);
      lastMeta = { ok: true, cached: false, message: '', gated: false, auth: false };
      TG.store.set('task_data', { at: Date.now(), value: groups });
      return groups;
    }).catch(function () {
      lastMeta = {
        ok: cached.length > 0,
        cached: cached.length > 0,
        message: cached.length ? '暂时无法同步，显示缓存数据' : '暂时无法获取任务',
        gated: false,
        auth: false
      };
      return cached;
    });
  }

  /**
   * 安全跳转：非法 URL（javascript:/data:/空/相对路径）一律不打开。
   * @param {string} url
   * @returns {boolean} 是否发起了跳转
   */
  function safeJump(url) {
    if (!on()) return false;
    const target = N.safeUrl(url, { allowExternal: true });
    if (!target || typeof window === 'undefined' || typeof window.open !== 'function') return false;
    try {
      window.open(target, '_blank', 'noopener,noreferrer');
      return true;
    } catch (err) {
      return false;
    }
  }

  /** 单条任务卡：块级兄弟节点，图标/名称/进度/积分同一水平线左对齐。 */
  function taskCardHTML(task) {
    const t = task || {};
    const cls = 'tg-task__item' + (t.done ? ' is-done' : '');
    const jumpable = !!t.url;
    const tag = jumpable ? 'button' : 'div';
    const attrs = jumpable
      ? ' type="button" data-action="task-jump" data-url="' + esc(t.url) + '"'
      : '';
    return '<' + tag + ' class="' + cls + '"' + attrs + '>' +
      '<span class="tg-task__icon">' + iconFor(t.icon) + '</span>' +
      '<span class="tg-task__main">' +
        '<span class="tg-task__name">' + esc(t.name) + '</span>' +
        '<span class="tg-task__meta">' +
          '<span class="tg-task__progress">' + esc(finishRatio(t)) + '</span>' +
        '</span>' +
      '</span>' +
      '<span class="tg-task__credit">' + esc(t.credit) + '</span>' +
      '</' + tag + '>';
  }

  /** 渲染任务中心隐藏屏；空态 / 登录引导 / 缓存提示均诚实展示，不白屏。 */
  function renderHome(root) {
    if (!on() || !root) return;
    root.innerHTML = '<div class="tg-task"><div class="tg-task__hint">正在加载任务…</div></div>';
    data().then(function (groups) {
      if (!on() || !root) return;
      const meta = lastMeta;
      const hint = meta.auth
        ? '<div class="tg-task__hint">' + esc(meta.message) + '</div>'
        : (meta.cached ? '<div class="tg-task__hint">' + esc(meta.message || '缓存数据') + '</div>' : '');
      if (!groups.length) {
        root.innerHTML = '<div class="tg-task">' + hint + ui.empty({
          icon: 'i-spark',
          title: meta.auth ? '登录后查看任务' : '暂无任务',
          desc: meta.auth ? '任务进度需要登录后在「我的」登录查看' : (meta.message || '站点当前没有发布任务')
        }) + '</div>';
        return;
      }
      root.innerHTML = '<div class="tg-task">' + hint + groups.map(function (group) {
        return '<div class="tg-task__group">' +
          '<div class="tg-task__grouptitle">' + esc(group.name) + '</div>' +
          '<div class="tg-task__list">' +
            group.items.map(taskCardHTML).join('') +
          '</div>' +
        '</div>';
      }).join('') + '</div>';
    });
  }

  ui.on('task-jump', function (el) {
    if (!on()) return;
    safeJump(el && el.getAttribute('data-url'));
  });

  TG.taskcenter = {
    data: data,
    normalizeTask: normalizeTask,
    finishRatio: finishRatio,
    buildGroups: buildGroups,
    safeJump: safeJump,
    taskCardHTML: taskCardHTML,
    renderHome: renderHome,
    gated: gated,
    on: on
  };
})(window.TG = window.TG || {});
