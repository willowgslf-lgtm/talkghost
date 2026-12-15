/**
 * follow.js — 关注 / 取关 + 关注 / 粉丝列表（拓展包 T04）。
 *
 * 数据源（实测 Q1，JSON 版）：
 *   POST b2/v1/checkFollowByids {ids:'1500,1501'} → {'1500':false}（id→bool 映射）
 *   POST b2/v1/AuthorFollow     {user_id:'1500'}  → 纯 boolean（不是 JSON 对象）
 *   POST b2/v1/getlmyAuthorFollowing / getlmyAuthorFollowers
 *       → [{my_data:{...}, user_data:{id,name,link,avatar}, state:'<button…>', ...}]
 *
 * 关键约定：
 *   · 主数据只取 my_data / user_data 里的纯 JSON 字段；
 *     state / verify_icon / b2zy_badges_html 等装饰 HTML **一律不 innerHTML**。
 *   · 关注状态每次回源 checkFollowByids，不长期缓存，避免错态。
 *   · 关注动作乐观更新 → 回查校正；失败回滚（即使站点语义偏差也能自愈）。
 *   · 关闭态所有方法不发请求、作者卡不出现关注按钮。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;
  const N = TG.normalize || {
    safeText: function (v) { return String(v == null ? '' : v).replace(/<[^>]*>/g, ''); },
    numId: function (v) { const m = /(\d+)/.exec(String(v == null ? '' : v)); return m ? m[1] : ''; },
    rowsOf: function (p) { return Array.isArray(p) ? p : (p && Array.isArray(p.data) ? p.data : []); }
  };

  /** 本会话内的关注态（只按 id 存 bool，不缓存到 localStorage）。 */
  const localState = Object.create(null);
  let listKind = 'followers';

  function on() {
    return !!(TG.addon && typeof TG.addon.on === 'function' && TG.addon.on());
  }

  function gated(fallback) {
    return !on() || !TG.api || typeof TG.api.call !== 'function'
      ? Promise.resolve(Object.assign({ ok: false, gated: true }, fallback))
      : null;
  }

  /**
   * 批量关注状态。
   * @param {Array<string|number>} ids
   * @returns {Promise<{ok:boolean,map:Object}>}
   */
  function state(ids) {
    const input = (Array.isArray(ids) ? ids : [ids]).map(function (id) {
      return N.numId(id);
    }).filter(Boolean);
    if (!input.length) return Promise.resolve({ ok: false, map: {} });
    const blocked = gated({ map: {} });
    if (blocked) return blocked;
    return TG.api.call('checkFollowByids', { ids: input.join(',') }).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error('follow-state');
      const map = {};
      input.forEach(function (id) { map[id] = false; });
      const data = env.data;
      Object.keys(data || {}).forEach(function (key) {
        const id = N.numId(key);
        if (id) map[id] = data[key] === true || data[key] === 1 || data[key] === '1';
      });
      Object.keys(map).forEach(function (id) { localState[id] = map[id]; });
      return { ok: true, map: map };
    }).catch(function () {
      const map = {};
      input.forEach(function (id) { map[id] = !!localState[id]; });
      return { ok: false, map: map };
    });
  }

  /**
   * 关注 / 取关：user_id 是站点标准命名；不传 type（实测语义未完全确定）。
   * 乐观更新后立即回查 checkFollowByids 校正；失败回滚。
   * @param {string|number} id
   * @param {boolean} want true=关注，false=取关
   */
  function follow(id, want) {
    const userId = N.numId(id);
    if (!userId) return Promise.resolve({ ok: false, followed: false, message: '用户编号无效' });
    if (!on()) return Promise.resolve({ ok: false, followed: false, gated: true });
    const before = !!localState[userId];
    const after = !!want;
    localState[userId] = after;
    patchAuthorButton(userId, after);
    return TG.api.call('AuthorFollow', { user_id: userId }).then(function (env) {
      // AuthorFollow 返回纯 boolean：normalizeCall 已把裸 false 归一成 ok:false。
      if (!env || !env.ok) throw new Error((env && env.message) || 'follow');
      // 成功也回查校正，避免站点 toggle 语义与本地预期相反。
      return state([userId]).then(function (res) {
        const real = Object.prototype.hasOwnProperty.call(res.map, userId)
          ? !!res.map[userId] : after;
        localState[userId] = real;
        patchAuthorButton(userId, real);
        return { ok: true, followed: real };
      });
    }).catch(function () {
      localState[userId] = before;
      patchAuthorButton(userId, before);
      return { ok: false, followed: before, message: '操作失败，请重试' };
    });
  }

  /** 列表条目归一：只取 JSON 字段，丢弃全部装饰 HTML 字段。 */
  function normalizeUser(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const main = r.user_data && typeof r.user_data === 'object'
      ? r.user_data
      : (r.my_data && typeof r.my_data === 'object' ? r.my_data : r);
    const id = N.numId(main.id || main.user_id || main.author_id || r.id);
    if (!id) return null;
    return {
      id: id,
      name: N.safeText(main.name || main.display_name || main.nickname),
      avatar: String(main.avatar || main.avatar_webp || ''),
      link: String(main.link || ''),
      followed: false
    };
  }

  function list(kind) {
    const blocked = gated({ rows: [] });
    if (blocked) return blocked;
    const endpoint = kind === 'following' ? 'getlmyAuthorFollowing' : 'getlmyAuthorFollowers';
    return TG.api.call(endpoint, {}).then(function (env) {
      if (!env || !env.ok || !env.data) throw new Error(endpoint);
      const rows = N.rowsOf(env.data).map(normalizeUser).filter(Boolean);
      return { ok: true, rows: rows, message: '' };
    }).catch(function () {
      return { ok: false, rows: [], message: '暂时无法获取列表' };
    });
  }

  function followers() {
    return list('followers');
  }

  function following() {
    return list('following');
  }

  /** 就地更新所有作者卡 / 作者页上的关注按钮（按 data-id 精确匹配，防串号）。 */
  function patchAuthorButton(id, followed) {
    if (typeof document === 'undefined') return;
    const key = N.numId(id);
    const nodes = document.querySelectorAll('[data-action="follow-toggle"][data-id="' + key + '"]');
    for (let i = 0; i < nodes.length; i += 1) {
      const btn = nodes[i];
      btn.classList.toggle('is-active', !!followed);
      btn.setAttribute('aria-pressed', followed ? 'true' : 'false');
      btn.textContent = followed ? '已关注' : '关注';
    }
  }

  /** 生成关注按钮 HTML（只在门控开启处调用；关闭态作者卡不出现该节点）。 */
  function buttonHTML(id) {
    if (!on()) return '';
    const key = N.numId(id);
    if (!key) return '';
    const followed = !!localState[key];
    return '<button class="tg-follow' + (followed ? ' is-active' : '') +
      '" type="button" data-action="follow-toggle" data-id="' + esc(key) +
      '" aria-pressed="' + (followed ? 'true' : 'false') + '">' +
      (followed ? '已关注' : '关注') + '</button>';
  }

  function renderList(container, kind) {
    if (!on() || !container) return Promise.resolve(null);
    listKind = kind === 'following' ? 'following' : 'followers';
    container.innerHTML = '<div class="tg-follow__list"><div class="tg-notice__hint">正在加载…</div></div>';
    return list(listKind).then(function (res) {
      if (!on() || !container) return res;
      const tabs = '<div class="tg-notice__tabs">' +
        '<button class="tg-notice__tab' + (listKind === 'followers' ? ' is-active' : '') +
          '" type="button" data-action="follow-list-tab" data-kind="followers">粉丝</button>' +
        '<button class="tg-notice__tab' + (listKind === 'following' ? ' is-active' : '') +
          '" type="button" data-action="follow-list-tab" data-kind="following">关注</button>' +
        '</div>';
      const body = res.rows.length
        ? res.rows.map(function (u) {
          return '<div class="tg-follow__row">' +
            ui.avatar(u.name || '灵', u.avatar, 'tg-avatar--32') +
            '<span class="tg-follow__name">' + esc(u.name || '匿名') + '</span>' +
            '</div>';
        }).join('')
        : ui.empty({ icon: 'i-user', title: '这里还没有人', desc: res.message || '暂时没有相关数据' });
      container.innerHTML = '<div class="tg-follow__list">' + tabs + body + '</div>';
      return res;
    });
  }

  ui.on('follow-toggle', function (el) {
    if (!on()) return;
    const id = N.numId(el.getAttribute('data-id'));
    if (!id) return;
    follow(id, !localState[id]).then(function (res) {
      if (!res.ok && res.message) TG.toast(res.message, 'warn');
      else if (res.ok) TG.toast(res.followed ? '已关注' : '已取消关注');
    });
  });

  ui.on('follow-list', function (el) {
    if (!on()) return;
    const kind = el && el.getAttribute('data-kind') === 'following' ? 'following' : 'followers';
    const sheet = ui.layer('sheet');
    if (!sheet) return;
    sheet.innerHTML = '<div class="tg-sheet" role="document">' +
      '<div class="tg-sheet__grab" aria-hidden="true"></div>' +
      '<div class="tg-sheet__head"><span class="tg-sheet__title">关注 / 粉丝</span>' +
      '<button class="tg-iconbtn" type="button" aria-label="关闭" data-action="close" data-layer="sheet">' +
      iconClose() + '</button></div>' +
      '<div class="tg-sheet__body" data-ref="followList"></div></div>';
    ui.stack.push('sheet', { kind: 'follow' });
    renderList(sheet.querySelector('[data-ref="followList"]'), kind);
  });

  ui.on('follow-list-tab', function (el) {
    if (!on()) return;
    const sheet = ui.layer('sheet');
    const box = sheet && sheet.querySelector('[data-ref="followList"]');
    renderList(box, el.getAttribute('data-kind'));
  });

  function iconClose() {
    return U.icon('i-close');
  }

  TG.follow = {
    state: state,
    follow: follow,
    followers: followers,
    following: following,
    list: list,
    normalizeUser: normalizeUser,
    renderList: renderList,
    patchAuthorButton: patchAuthorButton,
    buttonHTML: buttonHTML,
    /** 打开作者页时批量拉取按钮状态（仅数字 id，避免误按昵称）。 */
    patchFromAuthor: function (id) {
      const key = N.numId(id);
      if (!key || !on()) return;
      state([key]);
    }
  };
})(window.TG = window.TG || {});
