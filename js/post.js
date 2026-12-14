/**
 * post.js — 发帖功能。
 *
 * 职责：
 *   1. 发帖入口：主界面顶栏右侧动作按钮（app.js 的 POST_ACTION，任意 Tab 可见）
 *   2. 编辑器：标题（单行 input）+ 正文（多行 textarea），格式参考「发送邮件」
 *   3. 三种提交：
 *      - 立即发送：status=publish
 *      - 定时发送：status=future + date（ISO 8601），到点由站点侧自动发布
 *      - 存草稿：  status=draft
 *   4. 联网提交：A 步走 TG.api.call（/api/call → b2/v1/createPost）；
 *      A 步失败时兜底 W 步 TG.api.wp（/api/wp → wp/v2/posts，需服务端放行）
 *   5. 登录态：未登录时提示登录，登录成功后自动回到编辑器重试
 *
 * 约束：
 *   - 不修改既有文件（styles.css / profile.js / ui.js 等），专属样式以 <style> 内联注入
 *   - 编辑器是动态全屏覆盖层（ui.js 的 LAYER_NAMES 未含 post），但复用 TG.ui.stack 的
 *     压栈 / 历史 / 滚动锁 / 物理返回键语义，与既有覆盖层行为保持一致
 *
 * 对外接口（挂在 TG.post 上，参考 TG.reader / TG.player 的导出模式）：
 *   TG.post.open()          打开编辑器（未登录则先拉起登录层）
 *   TG.post.close()         关闭编辑器
 *   TG.post.submit(opts)    程序化提交 { title, content, status, date } → Envelope
 *   TG.post.isOpen()        编辑器是否打开
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const icon = U.icon;

  const STATUS_LABEL = { publish: '立即发送', future: '定时发送', draft: '存草稿' };
  const ACTION_OF = { draft: 'post-draft', future: 'post-send-timed', publish: 'post-send' };

  /* ==========================================================================
   * 专属样式（styles.css 由其他工程师维护，此处内联注入，避免改既有文件）
   * ========================================================================== */

  const CSS = [
    '.tg-layer--post { z-index: 85; }',
    '.tg-layer--post.is-open { display: flex; flex-direction: column; }',
    '.tg-post { padding-top: var(--sp-4); }',
    '.tg-post__area {',
    '  height: auto; min-height: 220px; padding: var(--sp-3);',
    '  line-height: 1.7; resize: none; font-family: inherit;',
    '}',
    '.tg-post__hint { margin: calc(var(--sp-1) * -1) 2px var(--sp-3); font-size: calc(11px * var(--ui-scale, 1)); line-height: 1.5; color: var(--text-3); }',
    '.tg-post__count { text-align: right; margin: calc(var(--sp-1) * -1) 2px var(--sp-3); font-size: calc(11px * var(--ui-scale, 1)); color: var(--text-3); }',
    '.tg-post__timer {',
    '  margin-bottom: var(--sp-4); padding: var(--sp-3);',
    '  background: var(--surface-2); border: 1px solid var(--line); border-radius: var(--r-2);',
    '}',
    '.tg-post__switch { display: flex; align-items: center; gap: var(--sp-2); font-size: calc(14px * var(--ui-scale, 1)); color: var(--text); cursor: pointer; }',
    '.tg-post__switch input { width: 18px; height: 18px; accent-color: var(--accent); }',
    '.tg-post__timerrow { margin-top: var(--sp-3); }',
    '.tg-post__timerrow.is-hidden { display: none; }',
    '.tg-post__timerhint { margin-top: var(--sp-2); font-size: calc(11px * var(--ui-scale, 1)); line-height: 1.5; color: var(--text-3); }',
    '.tg-post__actions { display: flex; gap: var(--sp-2); margin-top: var(--sp-3); padding-bottom: calc(var(--sp-5) + var(--safe-bottom)); }',
    '.tg-post__actions .tg-btn { flex: 1 1 0; min-width: 0; }'
  ].join('\n');

  function injectCSS() {
    const style = document.createElement('style');
    style.setAttribute('data-module', 'post');
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  /* ==========================================================================
   * 编辑器（动态全屏覆盖层）
   *
   * 发帖入口已移到顶栏（app.js 的 POST_ACTION → data-action="post-open"），
   * 不再创建悬浮按钮，从根本上消除对列表 / 设置项 / tab 标签的遮挡。
   * ========================================================================== */

  let editorEl = null;
  let titleInput = null;
  let contentInput = null;
  let timerOn = null;
  let timerAt = null;
  let timerRow = null;
  let contentCount = null;
  let busy = false;

  /** 正文长度上限（与站点 WP 默认一致，超出时前端先拦截）。 */
  const CONTENT_MAX = 5000;

  function editorHTML() {
    return '<div class="tg-layer tg-layer--post is-open" id="layer-post" role="dialog" aria-modal="true" aria-label="写帖子">' +
      '<div class="tg-bar">' +
        '<button class="tg-iconbtn" type="button" aria-label="返回" data-action="post-close">' + icon('i-back') + '</button>' +
        '<div class="tg-bar__title">写帖子</div>' +
        '<span class="tg-iconbtn is-placeholder" aria-hidden="true"></span>' +
      '</div>' +
      '<div class="tg-layer__body tg-post">' +
        '<label class="tg-field">' +
          '<span class="tg-field__label">标题</span>' +
          '<input class="tg-input" id="postTitle" type="text" maxlength="80" autocomplete="off" placeholder="一句话说清你的故事" />' +
        '</label>' +
        '<label class="tg-field">' +
          '<span class="tg-field__label">正文</span>' +
          '<textarea class="tg-input tg-post__area" id="postContent" rows="10" maxlength="' + CONTENT_MAX + '" placeholder="正文支持多行，段落之间空一行即可"></textarea>' +
        '</label>' +
        '<div class="tg-post__count" id="postContentCount">0 / ' + CONTENT_MAX + '</div>' +
        '<div class="tg-post__hint">提示：纯文本发布，站点按原文呈现；段落之间空一行即可。</div>' +
        '<div class="tg-post__timer">' +
          '<label class="tg-post__switch">' +
            '<input type="checkbox" id="postTimerOn" />' +
            '<span>定时发送</span>' +
          '</label>' +
          '<div class="tg-post__timerrow is-hidden" id="postTimerRow">' +
            '<input class="tg-input" id="postTimerAt" type="datetime-local" />' +
          '</div>' +
          '<div class="tg-post__timerhint">到点由站点自动发布，无需保持 App 开启。</div>' +
        '</div>' +
        '<div class="tg-post__actions">' +
          '<button class="tg-btn tg-btn--ghost" type="button" data-action="post-draft" data-label="存草稿">存草稿</button>' +
          '<button class="tg-btn tg-btn--ghost" type="button" data-action="post-send-timed" data-label="定时发送">定时发送</button>' +
          '<button class="tg-btn tg-btn--primary" type="button" data-action="post-send" data-label="立即发送">立即发送</button>' +
        '</div>' +
      '</div>' +
      '</div>';
  }

  /** 本地时间 → "YYYY-MM-DDTHH:mm"（datetime-local 所需格式）。 */
  function localInputValue(date) {
    return date.getFullYear() + '-' + U.pad2(date.getMonth() + 1) + '-' + U.pad2(date.getDate()) +
      'T' + U.pad2(date.getHours()) + ':' + U.pad2(date.getMinutes());
  }

  function buildEditor() {
    const el = document.createElement('div');
    el.innerHTML = editorHTML();
    editorEl = el.firstElementChild || el.querySelector('.tg-layer--post');
    if (!editorEl) return;
    titleInput = editorEl.querySelector('#postTitle');
    contentInput = editorEl.querySelector('#postContent');
    timerOn = editorEl.querySelector('#postTimerOn');
    timerAt = editorEl.querySelector('#postTimerAt');
    timerRow = editorEl.querySelector('#postTimerRow');
    contentCount = editorEl.querySelector('#postContentCount');

    // 定时默认值：现在 +1 小时，取整到 5 分钟
    const now = new Date();
    const def = new Date(now.getTime() + 60 * 60 * 1000);
    def.setMinutes(Math.ceil(def.getMinutes() / 5) * 5, 0, 0);
    if (timerAt) {
      timerAt.value = localInputValue(def);
      timerAt.min = localInputValue(now);
    }

    // 正文字数
    if (contentInput && contentCount) {
      contentInput.addEventListener('input', function () {
        contentCount.textContent = String(contentInput.value || '').length + ' / ' + CONTENT_MAX;
      });
    }

    // 定时开关：勾选时展开时间选择
    if (timerOn && timerRow) {
      timerOn.addEventListener('change', function () {
        const on = !!timerOn.checked;
        timerRow.classList.toggle('is-hidden', !on);
        if (on && timerAt) timerAt.focus();
      });
    }
  }

  function removeEditorDom() {
    if (!editorEl) return;
    if (editorEl.parentNode) editorEl.parentNode.removeChild(editorEl);
    editorEl = null;
    titleInput = null;
    contentInput = null;
    timerOn = null;
    timerAt = null;
    timerRow = null;
    contentCount = null;
  }

  /**
   * 打开发帖编辑器。
   * 未登录时先拉起登录层，登录成功后自动回到编辑器。
   */
  function open() {
    if (editorEl) {
      U.raf(function () {
        if (titleInput) titleInput.focus();
      });
      return;
    }
    if (!requireLogin(open)) return;
    buildEditor();
    if (!editorEl) return;
    const app = document.getElementById('app');
    if (app) app.appendChild(editorEl);
    // 复用覆盖层栈：历史 / 滚动锁 / 物理返回键语义与既有层一致
    TG.ui.stack.push('post');
    U.raf(function () {
      if (titleInput) titleInput.focus();
    });
  }

  /** 关闭编辑器（拆 DOM + 出栈）。 */
  function close() {
    if (!editorEl) return;
    removeEditorDom();
    const top = TG.ui.stack.top();
    if (top && top.name === 'post') TG.ui.stack.pop();
  }

  /* ==========================================================================
   * 登录闸门
   * ========================================================================== */

  /**
   * 发帖前置登录检查。
   * @param {Function} [replay] 登录成功后要重试的动作
   * @returns {boolean} 是否已登录（未登录时已提示并拉起登录层）
   */
  function requireLogin(replay) {
    if (TG.state.get('session').ok) return true;
    TG.toast('请先登录后再发帖', 'warn');
    if (TG.overlays && TG.overlays.auth && typeof TG.overlays.auth.open === 'function') {
      TG.overlays.auth.open({
        reason: '发帖需要先登录站点账号',
        replay: typeof replay === 'function' ? replay : null
      });
    }
    return false;
  }

  /* ==========================================================================
   * 提交
   ========================================================================== */

  /**
   * 从发帖成功信封里宽容提取新帖 {id,title,url,date}。
   * 返回体的新帖 id 字段名未在代码中确证：先试 id / post_id / ID / data.id，
   * 再退回从 url / link 的 /<digits>.html 正则提取；全失败返回 null（宁缺勿造）。
   * @param {Object} env Envelope
   * @param {Object} payload 本次提交参数
   * @returns {Object|null}
   */
  function extractPosted(env, payload) {
    const data = (env && env.data) || {};
    const root = (data.data && typeof data.data === 'object') ? data.data : data;
    const candidates = [root.id, root.post_id, root.ID, root.postId, data.id, data.post_id, data.ID];
    let id = '';
    for (let i = 0; i < candidates.length; i += 1) {
      const value = String(candidates[i] == null ? '' : candidates[i]).trim();
      if (/^\d+$/.test(value)) { id = value; break; }
    }
    const link = String(root.url || root.link || data.url || data.link || '');
    if (!id) {
      const match = /\/(\d+)\.html(?:[?#]|$)/.exec(link);
      if (match) id = match[1];
    }
    if (!id) return null;
    return {
      id: id,
      title: String(root.title || data.title || (payload && payload.title) || ''),
      url: link,
      date: String(root.date || root.date_gmt || data.date || '')
    };
  }

  /** 发帖成功后本地留痕（Q1 兜底数据源）；提取失败不写、不影响发帖成功提示。 */
  function notePosted(env, payload) {
    if (!env || !env.ok) return;
    if (!TG.data || typeof TG.data.recordMyPost !== 'function') return;
    const post = extractPosted(env, payload);
    if (post) TG.data.recordMyPost(post);
  }

  /**
   * 联网提交帖子。
   * A 步：/api/call → b2/v1/createPost（站点业务接口）；
   * W 步：A 步失败时兜底 /api/wp → wp/v2/posts（WP REST，需服务端放行）。
   * 任一步成功都会尝试本地留痕（TG.data.recordMyPost）。
   * @param {Object} payload { title, content, status, date? }
   * @returns {Promise<Object>} Envelope
   */
  function submitRemote(payload) {
    return TG.api.call('createPost', payload).then(function (env) {
      if (env && env.ok) { notePosted(env, payload); return env; }
      return TG.api.wp({ path: 'wp/v2/posts', method: 'POST', body: payload }).then(function (env2) {
        if (env2 && env2.ok) { notePosted(env2, payload); return env2; }
        return env2 || { ok: false, status: 0, message: '发帖失败，请稍后重试', reason: 'network' };
      });
    });
  }

  /**
   * 程序化提交（供 TG.post.submit 及外部调用）。
   * @param {{title:string, content:string, status:'draft'|'publish'|'future', date?:string, category?:number}} opts
   * @returns {Promise<Object>} Envelope（校验失败时同步返回失败信封）
   */
  function submit(opts) {
    const p = opts || {};
    const title = String(p.title || '').trim();
    const content = String(p.content || '').trim();
    if (!title) return Promise.resolve({ ok: false, status: 400, message: '标题不能为空', reason: 'param' });
    if (!content) return Promise.resolve({ ok: false, status: 400, message: '正文不能为空', reason: 'param' });

    const status = (p.status === 'draft' || p.status === 'future') ? p.status : 'publish';
    const payload = { title: title, content: content, status: status };
    // 网站发故事要选分类：createPost 用 category，WP REST 用 categories[]，两个都带
    // 以兼容服务端不同版本；未选分类时不发这两个字段。
    const category = Number(p.category) || 0;
    if (category > 0) {
      payload.category = category;
      payload.categories = [category];
    }
    if (status === 'future') {
      const raw = String(p.date || '').trim();
      const d = new Date(raw);
      if (!raw || Number.isNaN(d.getTime())) {
        return Promise.resolve({ ok: false, status: 400, message: '定时时间格式不正确', reason: 'param' });
      }
      if (d.getTime() <= Date.now()) {
        return Promise.resolve({ ok: false, status: 400, message: '定时时间必须晚于当前时间', reason: 'param' });
      }
      payload.date = d.toISOString();
    }
    if (!TG.state.get('session').ok) {
      return Promise.resolve({ ok: false, status: 401, message: '请先登录', reason: 'auth' });
    }
    return submitRemote(payload).then(function (env) {
      if (env && env.ok) return env;
      return env || { ok: false, status: 0, message: '发帖失败，请稍后重试', reason: 'network' };
    });
  }

  /** 从编辑器表单读取提交参数，校验失败返回 { error }。 */
  function readPayload(mode) {
    const title = String(titleInput.value || '').trim();
    const content = String(contentInput.value || '').trim();
    if (!title) return { error: '标题不能为空' };
    if (!content) return { error: '正文不能为空' };
    const status = mode === 'draft' ? 'draft' : (mode === 'future' ? 'future' : 'publish');
    const payload = { title: title, content: content, status: status };
    if (status === 'future') {
      const raw = String(timerAt.value || '').trim();
      if (!raw) return { error: '请选择定时发送的时间' };
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return { error: '定时时间格式不正确' };
      if (d.getTime() <= Date.now()) return { error: '定时时间必须晚于当前时间' };
      payload.date = d.toISOString();
    }
    return { payload: payload };
  }

  /** 提交中状态：禁用三个按钮，被点击的按钮显示「提交中…」。 */
  function setBusy(on, mode) {
    busy = on;
    if (!editorEl) return;
    const btns = editorEl.querySelectorAll('[data-action="post-draft"], [data-action="post-send-timed"], [data-action="post-send"]');
    for (let i = 0; i < btns.length; i += 1) {
      const btn = btns[i];
      if (on) {
        btn.disabled = true;
        if (mode && btn.getAttribute('data-action') === ACTION_OF[mode]) btn.textContent = '提交中…';
      } else {
        btn.disabled = false;
        const label = btn.getAttribute('data-label');
        if (label) btn.textContent = label;
      }
    }
  }

  /** 编辑器内按钮的统一提交逻辑。 */
  function editorSubmit(mode) {
    if (busy) return;
    const read = readPayload(mode);
    if (read.error) {
      TG.toast(read.error, 'warn');
      return;
    }
    if (!requireLogin(function () { editorSubmit(mode); })) return;
    setBusy(true, mode);
    submitRemote(read.payload).then(function (env) {
      setBusy(false);
      if (env && env.ok) {
        const msg = read.payload.status === 'future'
          ? '定时发送已安排，站点到点自动发布'
          : (read.payload.status === 'draft' ? '草稿已保存' : '发帖成功，等待站点处理');
        TG.toast(msg, 'ok');
        close();
        return;
      }
      TG.toast((env && env.message) || '发帖失败，请稍后重试', 'warn');
    });
  }

  /* ==========================================================================
   * 交互注册（全局 data-action 委托）
   * ========================================================================== */

  TG.ui.on('post-open', function () {
    open();
  });

  TG.ui.on('post-close', function () {
    close();
  });

  TG.ui.on('post-draft', function () {
    editorSubmit('draft');
  });

  TG.ui.on('post-send-timed', function () {
    editorSubmit('future');
  });

  TG.ui.on('post-send', function () {
    editorSubmit('publish');
  });

  /** 物理返回键 / 浏览器 back：closeTop 已把 post 出栈，这里只拆编辑器 DOM。 */
  TG.bus.on('tg:layer', function (payload) {
    if (!editorEl) return;
    if (payload && payload.name === 'post' && payload.open === false) removeEditorDom();
  });

  /* ==========================================================================
   * 导出
   * ========================================================================== */

  TG.post = {
    /** 打开发帖编辑器（未登录则先登录）。 */
    open: open,
    /** 关闭编辑器。 */
    close: close,
    /**
     * 程序化提交。
     * @param {{title:string, content:string, status:'draft'|'publish'|'future', date?:string, category?:number}} opts
     * @returns {Promise<Object>} Envelope
     */
    submit: submit,
    /** 编辑器是否打开。 */
    isOpen: function () {
      return !!editorEl;
    },
    /** 正文长度上限（前端校验与字数统计共用）。 */
    CONTENT_MAX: CONTENT_MAX
  };

  injectCSS();
})(window.TG = window.TG || {});
