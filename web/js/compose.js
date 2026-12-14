/**
 * compose.js — 统一发帖页（v4.3 · 底栏第 4 格，FB 邮件式录入）
 *
 * 一个页面承载两种发布：
 *   1) 灵异圈动态 → 必须选一个「已加入」的圈子，走 insertCircleTopic；
 *   2) 故事       → 走既有 TG.post.submit（createPost → wp/v2/posts 兜底）。
 *
 * 分类/圈子真源：getAllCircleData（站点顺序） + getCurrentUserCircleData（已加入 id）。
 * Q8 过滤：只排除管理/功能圈 53 / 54 / 55；未加入的圈子展示但禁用，
 * 绝不自动选中（站点 25 圈没有任何 default:true）。
 *
 * 对外契约：TG.compose.mount(root) —— 由 views.js 切到底栏第 4 格时调用。
 */
(function (TG) {
  'use strict';

  const esc = TG.util.esc;
  const DRAFT_KEY = 'compose-draft';
  const CIRCLE_CACHE_KEY = 'compose-circles-v2';
  const EXCLUDED_CIRCLE_IDS = [53, 54, 55]; // 网站事务 / 作者认证 / 预测师管理

  let circles = [];        // [{id, name, joined}]
  let selected = 0;
  let loading = false;
  let circlesError = false;
  // 发故事的真实分类取站点 wp/v2/categories（21 项，带 id），与网站一致
  let storyCats = [];      // [{id, name}]
  let selectedCat = 0;
  let storyLoading = false;
  let storyError = false;
  let publishing = false;
  let draft = TG.store.get(DRAFT_KEY, null) || { kind: 'circle', title: '', body: '', circle: 0, category: 0 };
  let kind = draft.kind === 'story' ? 'story' : 'circle';
  selectedCat = Number(draft.category) || 0;

  function toast(msg, level) {
    if (TG.toast) TG.toast(msg, level);
  }

  function saveDraft() {
    try {
      TG.store.set(DRAFT_KEY, draft);
    } catch (err) {
      /* 草稿写不进去也不能阻断发布 */
    }
  }

  function syncDraft() {
    draft.kind = kind;
    draft.circle = selected;
    draft.category = selectedCat;
    saveDraft();
  }

  /**
   * 摊平站点圈子名单。匿名实测是 {tags,list:[{tag_name,list:[circle]}]}，
   * 登录态可能多包一层 {code,message,data:{...}}（两层 data 时旧实现直接
   * rows.forEach 抛错 → catch → 红框）。本实现按深度递归找 list/data/circles，
   * 只把真正带 id/name 的条目当圈子，嵌套分组继续下钻。
   * @param {*} payload
   * @param {number} [depth]
   * @returns {Array<Object>}
   */
  function flatten(payload, depth) {
    const level = Number(depth) || 0;
    if (level > 5 || !payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload)) {
      const out = [];
      for (let i = 0; i < payload.length; i += 1) {
        const group = payload[i];
        if (!group || typeof group !== 'object') continue;
        if (Array.isArray(group.list) || Array.isArray(group.data) || Array.isArray(group.circles)) {
          const inner = flatten(group, level + 1);
          for (let j = 0; j < inner.length; j += 1) out.push(inner[j]);
        } else if (group.id || group.circle_id || group.name || group.title) {
          out.push(group);
        }
      }
      return out;
    }
    const preferred = payload.list || payload.data || payload.circles || payload.rows;
    if (!preferred) return [];
    return flatten(preferred, level + 1);
  }

  /**
   * 从「已加入圈子」接口抽出 id。该接口本身就是成员资格集合，
   * 所以只要来自它的 id 都算已加入，不要求条目带 in_circle 标记。
   * @param {*} payload
   * @param {boolean} [assumeJoined] true=整棵结构都按已加入集合解释
   * @returns {number[]}
   */
  function appliedJoinedIds(payload, assumeJoined) {
    const ids = [];
    function addId(value) {
      const id = Number(value && typeof value === 'object'
        ? (value.id || value.circle_id || value.circleId)
        : value) || 0;
      if (id > 0 && ids.indexOf(id) < 0) ids.push(id);
    }
    /** 站点带 circle_id 时 circles 是 {"219":{...}} 字典；匿名无参时是数组。 */
    function visit(item, depth, joined) {
      if (!item || typeof item !== 'object') {
        if (joined) addId(item);
        return;
      }
      const explicitTrue = item.in_circle === true || item.joined === true || item.is_joined === true;
      const explicitFalse = item.in_circle === false || item.joined === false || item.is_joined === false;
      if (explicitTrue || (joined && !explicitFalse && (item.id || item.circle_id || item.circleId))) {
        addId(item);
      } else if (!explicitFalse) {
        walk(item, depth + 1, joined);
      }
    }
    function walk(value, depth, joined) {
      if (!value || depth > 5) return;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) visit(value[i], depth, joined);
        return;
      }
      if (typeof value !== 'object') return;
      if (value.circles && typeof value.circles === 'object') {
        // 字典按 value 遍历；数组按元素遍历，两者都可能是站点的真实形状。
        const rows = Array.isArray(value.circles)
          ? value.circles
          : Object.keys(value.circles).map(function (k) { return value.circles[k]; });
        for (let i = 0; i < rows.length; i += 1) visit(rows[i], depth + 1, joined || true);
        return;
      }
      if (Array.isArray(value.list) || Array.isArray(value.data)) {
        walk(value.list || value.data, depth + 1, joined);
        return;
      }
      if (value.data && typeof value.data === 'object') {
        walk(value.data, depth + 1, joined);
        return;
      }
      // 直接就是「id → 圈子」字典（某些登录态返回不套 circles 键）
      const keys = Object.keys(value);
      if (keys.length && keys.every(function (k) { return /^\d+$/.test(k); })) {
        for (let i = 0; i < keys.length; i += 1) visit(value[keys[i]], depth + 1, joined);
      }
    }
    walk(payload, 0, !!assumeJoined);
    return ids;
  }

  function renderKind() {
    const buttons = document.querySelectorAll('[data-action="compose-kind"]');
    for (let i = 0; i < buttons.length; i += 1) {
      const on = buttons[i].getAttribute('data-kind') === kind;
      buttons[i].classList.toggle('is-on', on);
      buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const cats = document.getElementById('cpCats');
    if (cats) cats.hidden = false;
    const catTitle = document.getElementById('cpCatsTitle');
    if (catTitle) {
      catTitle.textContent = kind === 'circle'
        ? '发到灵异圈 · 选择圈子（仅已加入可选）'
        : '发到网站 · 选择故事分类';
    }
    const note = document.getElementById('cpNote');
    if (note) {
      note.textContent = kind === 'circle'
        ? '灵异圈动态写入站点圈子接口（insertCircleTopic），只能发到已加入的圈子；未发布成功会存为本地草稿，仅本机可见。'
        : '故事写入站点文章接口（createPost），分类与网站一致；未发布成功会存为本地草稿，仅本机可见。';
    }
    if (kind === 'story') loadStoryCats(false);
  }

  /** 站点文章分类：wp/v2/categories，公开只读（代理已放行匿名 GET）。 */
  function loadStoryCats(force) {
    if (storyLoading) return Promise.resolve(storyCats);
    if (storyCats.length && !force) {
      renderChips();
      return Promise.resolve(storyCats);
    }
    storyLoading = true;
    storyError = false;
    renderChips();
    return TG.api.wp({ path: 'wp/v2/categories', method: 'GET', body: { per_page: 100 } }).then(function (res) {
      storyLoading = false;
      const raw = res && res.ok ? res.data : null;
      storyCats = (Array.isArray(raw) ? raw : []).map(function (c) {
        return { id: Number(c && c.id) || 0, name: String((c && c.name) || '') };
      }).filter(function (c) { return c.id > 0 && c.name; });
      if (!storyCats.length) storyError = true;
      if (selectedCat && !storyCats.some(function (c) { return c.id === selectedCat; })) selectedCat = 0;
      renderChips();
      return storyCats;
    }).catch(function () {
      storyLoading = false;
      storyError = true;
      storyCats = [];
      renderChips();
      return storyCats;
    });
  }

  function renderChips() {
    const box = document.getElementById('cpChips');
    if (!box) return;
    const cats = document.getElementById('cpCats');
    const isStory = kind === 'story';
    if (cats) cats.classList.toggle('is-error', isStory ? !!storyError : !!circlesError);
    if (isStory) {
      if (!storyCats.length) {
        box.innerHTML = storyError
          ? '<button class="cp-chip" type="button" data-action="compose-cats-retry">故事分类加载失败，点击重试</button>'
          : '<span class="cp-note" style="padding:0">故事分类加载中…</span>';
        return;
      }
      box.innerHTML = storyCats.map(function (c) {
        return '<button class="cp-chip' + (c.id === selectedCat ? ' on' : '') + '" type="button"' +
          ' data-action="compose-cat" data-kind="story" data-id="' + c.id + '">' + esc(c.name) + '</button>';
      }).join('');
      return;
    }
    if (!circles.length) {
      box.innerHTML = circlesError
        ? '<button class="cp-chip" type="button" data-action="compose-circles-retry">圈子列表加载失败，点击重试</button>'
        : '<span class="cp-note" style="padding:0">圈子列表加载中…</span>';
      return;
    }
    box.innerHTML = circles.map(function (c) {
      const on = c.id === selected ? ' on' : '';
      const disabled = c.joined ? '' : ' disabled aria-disabled="true"';
      const label = esc(c.name) + (c.joined ? '' : ' <span class="cp-chip__lock">未加入</span>');
      return '<button class="cp-chip' + on + '" type="button" data-action="compose-cat" data-kind="circle" data-id="' + c.id + '"' +
        disabled + ' title="' + (c.joined ? '发到该圈子' : '请先加入该圈子') + '">' + label + '</button>';
    }).join('');
  }

  /**
   * 公开只读圈子接口：站点对无效 Bearer 回 403（实测 jwt_auth_invalid_token），
   * 本地代理也可能把「带 token 但业务失败」归一成 status 200 + reason=forbidden。
   * 这两种失败都不该让发帖页落成红框 —— 两个接口匿名 POST 实测稳定 200，
   * 所以任何一次失败都再匿名请求一次，拿站点真源回来。
   * @param {string} endpoint
   * @param {Object} params
   */
  function readCircleEndpoint(endpoint, params, usable) {
    return TG.api.call(endpoint, params).then(function (res) {
      // ok:true 但业务体为空（站点把失败写在 data.status 里、代理仍判成功）
      // 同样要匿名重取，否则真机就是「有登录态却红框」。
      if (res && res.ok && (!usable || usable(res.data))) return res;
      return TG.api.call(endpoint, params, { anonymous: true });
    });
  }

  /** 圈子列表 + 已加入集合并行拉取；任一失败才用上次缓存，不塞硬编码兜底。 */
  function loadCircles(force) {
    if (loading) return Promise.resolve(circles);
    const cached = TG.store.get(CIRCLE_CACHE_KEY, null);
    if (!force && Array.isArray(cached) && cached.length) {
      circles = cached;
      if (selected && !circles.some(function (c) { return c.id === selected && c.joined; })) selected = 0;
      renderChips();
      return Promise.resolve(circles);
    }
    loading = true;
    circlesError = false;
    renderChips();
    return Promise.all([
      readCircleEndpoint('getAllCircleData', { paged: 1 }, function (data) {
        return flatten(data).length > 0;
      }),
      readCircleEndpoint('getCurrentUserCircleData', {}, function (data) {
        return appliedJoinedIds(data, true).length > 0;
      })
    ]).then(function (results) {
      loading = false;
      const allRes = results[0];
      const meRes = results[1];
      // 即使信封被代理判成失败，只要 data 里还有业务体就用它——
      // 「status 200 + reason=forbidden + 完整 data」在已登录真实场景下出现过。
      const joinedIds = appliedJoinedIds(meRes && meRes.data ? meRes.data : null, true);
      const raw = flatten(allRes && allRes.data ? allRes.data : null);
      circles = raw.map(function (c) {
        const id = Number(c && (c.id || c.circle_id)) || 0;
        return {
          id: id,
          name: String((c && (c.name || c.title)) || ''),
          joined: id > 0 && (joinedIds.indexOf(id) >= 0 || c.in_circle === true)
        };
      }).filter(function (c) {
        return c.id > 0 && c.name && EXCLUDED_CIRCLE_IDS.indexOf(c.id) < 0;
      });
      if (!circles.length && Array.isArray(cached) && cached.length) {
        // 站点本次返回空名单不能抹掉已知圈子；缓存只作为展示兜底，发布仍需站点校验。
        circles = cached;
      }
      if (!circles.length) circlesError = true;
      if (selected && !circles.some(function (c) { return c.id === selected && c.joined; })) selected = 0;
      if (circles.length) {
        try {
          TG.store.set(CIRCLE_CACHE_KEY, circles);
        } catch (err) {
          /* 缓存失败不影响本次使用 */
        }
      }
      renderChips();
      return circles;
    }).catch(function () {
      loading = false;
      // 网络/代理异常时保留上次成功拿到的圈子，不把已加载的列表变成红框。
      if (Array.isArray(cached) && cached.length) {
        circles = cached;
        circlesError = false;
        if (selected && !circles.some(function (c) { return c.id === selected && c.joined; })) selected = 0;
      } else {
        circles = [];
        circlesError = true;
      }
      renderChips();
      return circles;
    });
  }

  function bindInputs() {
    const ti = document.getElementById('cpTitle');
    const bo = document.getElementById('cpBody');
    if (ti) {
      ti.value = String(draft.title || '');
      ti.addEventListener('input', function () {
        draft.title = ti.value;
        saveDraft();
      });
    }
    if (bo) {
      bo.value = String(draft.body || '');
      bo.addEventListener('input', function () {
        draft.body = bo.value;
        saveDraft();
      });
    }
    selected = Number(draft.circle) || 0;
  }

  function mount(root) {
    if (!root) return;
    // 邮件式主体不变；顶部多一行发布类型，圈子区只在「灵异圈动态」下出现
    root.innerHTML =
      '<div class="cp-canvas">' +
        '<div class="cp-kind" role="tablist" aria-label="发布类型">' +
          '<button class="cp-kind__btn" type="button" data-action="compose-kind" data-kind="circle">发到灵异圈</button>' +
          '<button class="cp-kind__btn" type="button" data-action="compose-kind" data-kind="story">发故事</button>' +
        '</div>' +
        '<div class="cp-sheet">' +
          '<label class="cp-field"><span class="cp-k">主题</span>' +
            '<input id="cpTitle" class="cp-input" type="text" maxlength="60" placeholder="给你的故事起个标题">' +
          '</label>' +
          '<div class="cp-rule"></div>' +
          '<textarea id="cpBody" class="cp-body" placeholder="写下你的灵异经历…"></textarea>' +
          '<div class="cp-rule"></div>' +
          '<div class="cp-tools">' +
            '<button class="cp-tool" id="cpImg" aria-label="图片" data-action="compose-tool" data-tool="图片" type="button">' +
              '<svg class="icon" aria-hidden="true"><use href="#i-cp-image"/></svg></button>' +
            '<button class="cp-tool" id="cpHash" aria-label="话题" data-action="compose-tool" data-tool="话题" type="button">' +
              '<svg class="icon" aria-hidden="true"><use href="#i-cp-hash"/></svg></button>' +
            '<span class="cp-hint">本地草稿 · 自动保存</span>' +
          '</div>' +
        '</div>' +
        '<div class="cp-cats" id="cpCats"><div class="cp-cats-t" id="cpCatsTitle">发到灵异圈 · 选择圈子（仅已加入可选）</div>' +
          '<div class="cp-chips" id="cpChips"></div></div>' +
        '<div class="cp-note" id="cpNote"></div>' +
      '</div>';
    bindInputs();
    renderKind();
    renderChips();
    // 每次进入都重新取一次「已加入」集合：成员资格会变，不能拿旧缓存冒充当前权限
    loadCircles(true);
  }

  function setPublishing(on) {
    publishing = !!on;
    const btn = document.querySelector('[data-action="compose-publish"]');
    if (!btn) return;
    btn.disabled = !!on;
    btn.textContent = on ? '发布中…' : '发布';
  }

  function fail(message) {
    const ti = document.getElementById('cpTitle');
    const bo = document.getElementById('cpBody');
    draft = {
      kind: kind,
      title: ti ? ti.value : draft.title,
      body: bo ? bo.value : draft.body,
      circle: selected,
      category: selectedCat
    };
    saveDraft();
    toast(message || '未发布成功，已存为本地草稿（仅本机可见）', 'warn');
  }

  /** 校验顺序：标题 → 正文 →（灵异圈）已加入圈子。 */
  function publish() {
    if (publishing) return;
    const ti = document.getElementById('cpTitle');
    const bo = document.getElementById('cpBody');
    if (!ti || !bo) return;
    const title = String(ti.value || '').replace(/\s+/g, ' ').trim();
    const body = String(bo.value || '').trim();
    if (!title) {
      toast('请先填写主题');
      ti.focus();
      return;
    }
    if (!body) {
      toast('写点正文再发布吧');
      bo.focus();
      return;
    }

    let task = null;
    if (kind === 'circle') {
      let cat = null;
      for (let i = 0; i < circles.length; i += 1) {
        if (circles[i].id === selected && circles[i].joined) cat = circles[i];
      }
      if (!cat) {
        circlesError = true;
        renderChips();
        toast('请选择要发布的圈子（仅已加入可选）');
        return;
      }
      task = TG.api.call('insertCircleTopic', {
        type: 'say', circle: cat.id, title: title, content: body
      }).then(function (res) {
        if (!res || !res.ok) return fail(res && res.message);
        const payload = res.data || {};
        const topicId = String(payload.topic_id || payload.id || '').trim();
        TG.circle.prependTopic({
          topic_id: topicId,
          title: title, content: body, type: 'say',
          author: { name: '我' },
          date: Math.floor(Date.now() / 1000),
          circle_id: cat.id, circle_name: cat.name, images: []
        });
        // 3.3.3：圈子发帖成功写本机留痕（my_posts），供「我的发布」离线兜底。
        // 无站点 id 时不写留痕（宁缺勿造），也不影响发布成功提示。
        if (topicId && TG.data && typeof TG.data.recordMyPost === 'function') {
          TG.data.recordMyPost({
            source: 'circle',
            id: topicId,
            topicId: topicId,
            title: title,
            content: body,
            date: Math.floor(Date.now() / 1000),
            circleName: cat.name
          });
        }
        clearForm();
        toast('已发布到灵异圈');
        TG.app.go('circle');
      });
    } else {
      if (!selectedCat) {
        storyError = true;
        renderChips();
        toast('请选择故事分类');
        return;
      }
      // 复用既有发故事链路：createPost → wp/v2/posts 兜底，登录校验也在里面
      task = TG.post.submit({ title: title, content: body, status: 'publish', category: selectedCat }).then(function (res) {
        if (!res || !res.ok) return fail(res && res.message);
        clearForm();
        toast('故事发布成功');
        TG.app.go('discover');
      });
    }

    setPublishing(true);
    Promise.resolve(task).catch(function () {
      fail();
    }).then(function () {
      setPublishing(false);
    });
  }

  function clearForm() {
    draft = {
      kind: kind, title: '', body: '',
      circle: kind === 'circle' ? selected : 0,
      category: kind === 'story' ? selectedCat : 0
    };
    saveDraft();
    const ti = document.getElementById('cpTitle');
    const bo = document.getElementById('cpBody');
    if (ti) ti.value = '';
    if (bo) bo.value = '';
  }

  /* 全局 data-action 委托 */
  TG.ui.on('compose-publish', publish);
  TG.ui.on('compose-kind', function (el) {
    const next = el.getAttribute('data-kind') === 'story' ? 'story' : 'circle';
    if (next === kind) return;
    kind = next;
    syncDraft();
    renderKind();
    renderChips();
  });
  TG.ui.on('compose-cat', function (el) {
    const id = Number(el.getAttribute('data-id')) || 0;
    if (el.getAttribute('data-kind') === 'story') {
      const hit = storyCats.filter(function (c) { return c.id === id; })[0];
      if (!hit) return;
      selectedCat = id;
      storyError = false;
    } else {
      const hit = circles.filter(function (c) { return c.id === id; })[0];
      if (!hit || !hit.joined) {
        toast('请先加入该圈子', 'warn');
        return;
      }
      selected = id;
      circlesError = false;
    }
    syncDraft();
    renderChips();
  });
  TG.ui.on('compose-circles-retry', function () {
    loadCircles(true);
  });
  TG.ui.on('compose-cats-retry', function () {
    loadStoryCats(true);
  });
  TG.ui.on('compose-tool', function (el) {
    toast((el.getAttribute('data-tool') || '该功能') + '暂未开放');
  });

  TG.compose = {
    mount: mount,
    loadCircles: loadCircles,
    loadStoryCats: loadStoryCats,
    get circles() { return circles; },
    get storyCats() { return storyCats; }
  };
})(window.TG = window.TG || {});
