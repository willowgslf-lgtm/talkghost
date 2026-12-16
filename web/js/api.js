/**
 * api.js — 全站唯一 fetch 出口。
 *
 * 契约：所有方法返回 Envelope，除 AbortError 外不抛异常。
 *   Envelope = { ok, status, data, message, reason }
 *   status: 0 网络/代理不可用 · 401 未登录 · 404 壳不支持 · 2xx 成功
 *   reason: '' | 'auth' | 'param' | 'moderated' | 'network' | 'unsupported' | 'timeout' | 'engine'
 *
 * 上层只判 env.status === 401 / env.reason，不解析站点原始错误串。
 */
(function (TG) {
  'use strict';

  const DEFAULT_TIMEOUT = 15000;

  /**
   * 浏览类只读接口：访问公开内容（圈子动态/详情/评论列表/文章流），未登录也应可读。
   * 这些接口返回 401 只表示「当前接口需要登录」，并不代表会话过期，
   * 因此不广播 tg:auth-lost，避免未登录浏览公开内容时被误登出 / 弹「登录已过期」。
   * 与 Router.kt 的 ANON_ENDPOINTS 及 circle.js 的读取调用对齐。
   * 写操作（postVote / commentSubmit / insertCircleTopic / joinCircle 等）不在此列，
   * 其 401 仍按会话过期处理（确实需要重新登录）。
   */
  const READ_ONLY_ENDPOINTS = {
    getTopicList: 1,
    getTopicCommentList: 1,
    getAllCircleData: 1,
    // 匿名 POST 实测 200（circles:[]），未登录进发帖页不该把它当会话过期
    getCurrentUserCircleData: 1,
    getCircleTopCats: 1,
    getDataByTopicId: 1,
    getPostVote: 1,
    getCommentList: 1,
    getNewComments: 1,
    getStreamList: 1,
    // 快讯 tab：站点匿名 POST 实测 200（{data:[],pages:0}），401 不代表会话过期
    getNewsflashesList: 1,
    // T01–T04 拓展包只读接口：401 只表示「该接口需登录」，不广播全局登出。
    // 关闭态这些接口根本不会被调用（各 service 与 api.search 均有 TG.addon.on() 门控）。
    'app/getUserFavorites': 1,
    'app/getInfomationCats': 1,
    'app/getInfomationIndex': 1,
    'app/getInfomationSingle': 1,
    getInfomationList: 1,
    getUserGoldData: 1,
    getGoldList: 1,
    getGoldTop: 1,
    'app/getAnnouncements': 1,
    getLatestAnnouncement: 1,
    'app/getAbout': 1,
    checkFollowByids: 1,
    getlmyAuthorFollowing: 1,
    getlmyAuthorFollowers: 1,
    // FEATURES2 第二梯队只读接口（任务中心 / 文档中心 / 问答频道）：
    // 401 只表示「该接口当前无登录态」，不广播全局登出；关闭态各 service 已先门控。
    // getTaskData 需登录，未登录时前端显示引导且不请求，这里仅兜底抑制误登出。
    getTaskData: 1,
    'app/documentIndex': 1,
    'app/documentSingle': 1,
    getAskData: 1,
    getAnswerData: 1,
    // VOTE R1/R2 只读查询：评论已赞态 / 链接投票态（架构师实测匿名 POST 200）。
    // 401 只表示「该接口需登录」，不广播全局登出；写端点 commentVote / linkVote 不在此列。
    commentVoteData: 1,
    getLinkVote: 1
  };

  /**
   * 组装统一信封。
   * @param {boolean} ok
   * @param {number} status
   * @param {*} data
   * @param {string} [message]
   * @param {string} [reason]
   */
  let lastAuthLost = 0;

  /** 收到 401 时广播一次（30 秒去重），由 app.js 做静默登出 + 一次 toast。 */
  function noteAuthLost() {
    const now = Date.now();
    if (now - lastAuthLost < 30000) return;
    lastAuthLost = now;
    if (TG.bus) TG.bus.emit('tg:auth-lost', { at: now });
  }

  function envelope(ok, status, data, message, reason) {
    return {
      ok: !!ok,
      status: Number(status) || 0,
      data: data === undefined ? null : data,
      message: String(message || ''),
      reason: String(reason || '')
    };
  }

  /**
   * 从站点 payload 里尽力提取一句中文错误文案（前端只 toast message）。
   * @param {*} payload
   * @returns {string}
   */
  function pickMessage(payload) {
    if (!payload) return '';
    if (typeof payload === 'string') return payload.slice(0, 200);
    if (typeof payload === 'object') {
      if (typeof payload.message === 'string') return payload.message;
      if (typeof payload.error === 'string') return payload.error;
      if (typeof payload.code === 'string' && typeof payload.message !== 'string') {
        return payload.code;
      }
      const inner = payload.data;
      if (inner && typeof inner === 'object') {
        if (typeof inner.message === 'string') return inner.message;
        if (typeof inner.error === 'string') return inner.error;
      }
    }
    return '';
  }

  /**
   * 错误分类（唯一实现点）。判定顺序：网络 → 登录 → 不可用 → 审核 → 参数 → 其它。
   * 业务词（审核/频率）优先于登录关键词，避免把「评论太快」误判成会话过期。
   * @param {Object} env
   * @returns {string}
   */
  function classify(env) {
    if (!env || env.ok) return '';
    if (env.status === 0) return 'network';
    if (env.status === 401) return 'auth';
    if (env.status === 404) return 'unsupported';
    const msg = String(env.message || '');
    if (/审核|待审|敏感|禁止|频率|太快|间隔|重复|请勿/.test(msg)) return 'moderated';
    if (env.status >= 500) return 'network';
    if (env.status === 400 || env.status === 422) return 'param';
    if (/参数|缺少|不能为空|invalid|missing|required/i.test(msg)) return 'param';
    return 'error';
  }

  /**
   * 底层请求：统一超时、统一错误信封、统一 JSON 解析。
   * @param {string} path
   * @param {{method?:string, body?:*, timeout?:number, binary?:boolean, signal?:AbortSignal}} [opts]
   * @returns {Promise<Object>} Envelope（binary 时附带 blob / cacheKey）
   */
  function request(path, opts) {
    const options = opts || {};
    const method = options.method || 'GET';
    const timeout = Number(options.timeout) || DEFAULT_TIMEOUT;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(function () {
      ctrl.abort();
    }, timeout) : 0;

    // 外部 signal 与本层超时 signal 需要联动
    if (ctrl && options.signal) {
      if (options.signal.aborted) ctrl.abort();
      else options.signal.addEventListener('abort', function () {
        ctrl.abort();
      }, { once: true });
    }

    const init = { method: method, credentials: 'same-origin' };
    if (ctrl) init.signal = ctrl.signal;
    if (options.body !== undefined && options.body !== null) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(options.body);
    }

    return fetch(path, init).then(function (res) {
      if (timer) clearTimeout(timer);
      const status = res.status;
      if (options.binary) {
        if (!res.ok) {
          // 服务端 JSON 里的 reason 更准确（edge_tts_missing / busy / timeout / engine）
          return res.text().then(function (text) {
            let body = null;
            if (text) {
              try {
                body = JSON.parse(text);
              } catch (err) {
                body = null;
              }
            }
            const msg = pickMessage(body) || '音频合成失败';
            const reason = (body && body.reason)
              ? String(body.reason)
              : classify(envelope(false, status, null, text));
            return envelope(false, status, null, msg, reason);
          }).catch(function () {
            return envelope(false, status, null, '音频合成失败', 'engine');
          });
        }
        return res.blob().then(function (blob) {
          const out = envelope(true, status, blob, '');
          out.cacheKey = res.headers.get('X-TTS-Key') || '';
          out.cacheHit = (res.headers.get('X-TTS-Cache') || '') === 'hit';
          return out;
        });
      }
      return res.text().then(function (text) {
        let body = null;
        if (text) {
          try {
            body = JSON.parse(text);
          } catch (err) {
            body = null;
          }
        }
        if (!res.ok) {
          const msg = pickMessage(body) || httpMessage(status);
          // 浏览类读取接口的 401 由 api.call() 标记为 noAuthBroadcast：
          // 只表示「该接口需登录」，并非会话过期，禁止广播全局登出。
          if (status === 401 && !options.noAuthBroadcast) noteAuthLost();
          return envelope(false, status, body, msg, classify(envelope(false, status, body, msg)));
        }
        if (body === null) return envelope(false, 502, null, '返回数据格式异常', 'parse');
        return envelope(true, status, body, '');
      });
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      const aborted = err && (err.name === 'AbortError' || err.code === 20);
      return envelope(
        false,
        aborted ? 0 : 0,
        null,
        aborted ? '请求超时，请重试' : '本地服务未启动 · 仅离线阅读',
        aborted ? 'timeout' : 'network'
      );
    });
  }

  /** HTTP 状态码兜底文案（不含站点内部提示时使用）。 */
  function httpMessage(status) {
    if (status === 401) return '请先登录';
    if (status === 403) return '没有权限';
    if (status === 404) return '内容不存在';
    if (status >= 500) return '服务暂时不可用，请稍后重试';
    return '请求失败，请稍后重试';
  }

  /**
   * `/api/call` 二次归一：HTTP 200 但站点返回非 200 时也要变成失败信封。
   * @param {Object} raw
   * @returns {Object} Envelope
   */
  function normalizeCall(raw) {
    if (raw.status === 0) return raw;
    const body = raw.data || {};
    const siteStatus = Number(body.status) || 0;
    const payload = body.data;
    // 站点 postVote / commentVote 会用裸 false 表示「操作未被接受」；
    // 即使代理回 ok:true 也不能当成点赞成功，否则前端回滚逻辑永远走不到。
    const scalarFailed = payload === false || payload === 0;
    if (raw.ok && body.ok !== false && (siteStatus === 0 || siteStatus === 200) && !scalarFailed) {
      return envelope(true, 200, payload, '');
    }
    const status = siteStatus || raw.status || 502;
    const msg = pickMessage(payload) || raw.message ||
      (scalarFailed ? '站点未接受本次操作，请重试' : httpMessage(status));
    // 代理已明确判定为业务性拒绝（reason='forbidden'：本次请求没带 token 却被站点要求登录）
    // 时，不再按文案反推 401 —— 否则「点赞失败」会被渲染成「请先登录」并误导用户以为被登出。
    const explicitReason = (typeof body.reason === 'string') ? body.reason : '';
    // 站点用 user_error /「登录已过期，请重新登录」等表达未登录或过期，归一成 401 供上层统一处理。
    // 过期语义词必须一起认（实测 token 过期时站点回 comment_error +「登录已过期，请重新登录」，
    // 不含「请先登录/未登录」，只认旧词会把真过期当成普通失败）。
    const authish = explicitReason !== 'forbidden' &&
      /请先登录|未登录|user_error|rest_forbidden|需要登录|登录已过期|登录过期|重新登录|登录失效/.test(msg);
    const finalStatus = authish ? 401 : status;
    const reason = explicitReason ||
      (authish ? 'auth' : classify(envelope(false, finalStatus, payload, msg)));
    return envelope(false, finalStatus, payload, msg, reason);
  }

  const api = {
    /** 原始 GET（仅 /api/* 同源路径）。 */
    get: function (path, opts) {
      return request(path, Object.assign({ method: 'GET' }, opts || {}));
    },
    /** 原始 POST。 */
    post: function (path, body, opts) {
      return request(path, Object.assign({ method: 'POST', body: body || {} }, opts || {}));
    },
    /**
     * 站点接口透传（b2/v1）。
     * @param {string} endpoint
     * @param {Object} [params]
     * @param {{timeout?:number, signal?:AbortSignal, anonymous?:boolean}} [opts]
     *   anonymous=true 时本地代理本次不附带登录令牌，用于站点公开只读接口在
     *   token 过期后回 403 的兜底重试（实测 getAllCircleData / getCurrentUserCircleData
     *   带无效 Bearer 会 403 jwt_auth_invalid_token，匿名 POST 却稳定 200）。
     */
    call: function (endpoint, params, opts) {
      const ep = String(endpoint || '');
      const options = opts || {};
      const payload = Object.assign({ endpoint: ep }, params || {});
      if (options.anonymous === true) payload.anonymous = true;
      // 浏览类读取接口返回 401 不广播 tg:auth-lost，避免误登出；
      // 写操作（点赞/评论/发帖/加圈）的 401 仍走会话过期逻辑。
      const noAuthBroadcast = Object.prototype.hasOwnProperty.call(READ_ONLY_ENDPOINTS, ep);
      return request('/api/call', Object.assign({
        method: 'POST',
        body: payload,
        noAuthBroadcast: noAuthBroadcast
      }, options)).then(normalizeCall);
    },
    /**
     * 消息通知：复用 /api/call 的 getUserMessage 透传，不新增代理路由。
     * 代理把站点 {pages, unread, data:[...]} 归一成 {rows, pages, unread}；
     * 同时兼容旧代理直接下发数组的形状，避免版本不一致时列表空白。
     * @returns {Promise<Object>} Envelope.data = {rows, unread, pages}
     */
    message: {
      list: function (opts) {
        // 未登录时读消息返回 401 是「该接口需要登录」，不是会话过期：
        // 抑制全局 auth-lost 广播，避免进「我的」就误弹「登录已过期」。
        return api.call('getUserMessage', {}, Object.assign({ noAuthBroadcast: true }, opts || {}))
          .then(function (env) {
          if (!env || !env.ok) return env || envelope(false, 0, null, '消息读取失败', 'network');
          const d = env.data || {};
          const rows = d.rows || (d.data && d.data.rows) ||
            (Array.isArray(d) ? d : (Array.isArray(d.data) ? d.data : []));
          const uv = Number(d.unread !== undefined ? d.unread : (d.data && d.data.unread));
          const pv = Number(d.pages !== undefined ? d.pages : (d.data && d.data.pages));
          return envelope(true, env.status || 200, {
            rows: Array.isArray(rows) ? rows : [],
            unread: isFinite(uv) ? uv : 0,
            pages: isFinite(pv) && pv > 0 ? pv : 1
          }, '');
        });
      }
    },
    /**
     * 我的发布：复用既有 GET /api/author/<key>（server.py 已实现，返回 posts，
     * 来源 wp/v2/posts?author=<wp_id>），不新增代理路由、不改 server.py。
     * 归一为 {rows}，只保留纯数字 id（与 reader.open / /api/article/<id> 同构）。
     * 401（未登录 / 壳不支持）只在列表内展示未登录态，不广播 tg:auth-lost。
     * @param {string} userKey session.user 的 slug（优先非数字）或 id
     * @returns {Promise<Object>} Envelope.data = {rows: Array}
     */
    myPosts: {
      list: function (userKey) {
        const key = String(userKey == null ? '' : userKey).trim();
        if (!key) return Promise.resolve(envelope(false, 400, null, '缺少用户标识', 'param'));
        return api.get('/api/author/' + encodeURIComponent(key), {
          timeout: 20000,
          noAuthBroadcast: true
        }).then(function (env) {
          if (!env || !env.ok) return env || envelope(false, 0, null, '我的发布加载失败', 'network');
          const body = env.data || {};
          // /api/author 在 HTTP 200 下也可能用 ok:false 表达业务失败，不能当成功。
          if (body.ok === false) {
            return envelope(false, env.status || 502, null,
              pickMessage(body) || '我的发布加载失败', classify(envelope(false, env.status || 502, body, '')));
          }
          const raw = Array.isArray(body.posts) ? body.posts : [];
          const rows = [];
          raw.forEach(function (post) {
            if (!post || typeof post !== 'object') return;
            const id = String(post.id == null ? '' : post.id);
            if (!/^\d+$/.test(id)) return;
            rows.push({
              id: id,
              title: String(post.title || ''),
              url: String(post.url || post.link || ''),
              date: String(post.date || post.date_gmt || ''),
              excerpt: String(post.excerpt || ''),
              image: String(post.image || ''),
              categories: Array.isArray(post.categories) ? post.categories : [],
              author: String(post.author || ''),
              author_id: String(post.author_id || '')
            });
          });
          // wpId 供快讯源复用：slug 用户的 /api/author/<user_code> 已回填真实数字 id，
          // 前端无需再解析一次作者页；老代理没有该字段时为空串，由数字 uid 兜底。
          const wpId = String((body.author && body.author.wp_id) || '');
          return envelope(true, env.status || 200, { rows: rows, wpId: wpId }, '');
        });
      }
    },
    /** 会话探活：proxy 存活即 ok，是否登录看 data.ok；带上 30 天有效期的 expiresAt。 */
    status: function () {
      return request('/api/status', { timeout: 6000 }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        return envelope(true, raw.status, {
          ok: !!body.ok,
          user: body.user || null,
          expiresAt: body.expiresAt || ''
        }, '');
      });
    },
    /** 登录（成功后代理下发 tg_session Cookie）。 */
    login: function (username, password) {
      return request('/api/login', {
        method: 'POST',
        body: { username: String(username || ''), password: String(password || '') },
        timeout: 20000
      }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        if (raw.ok && body.ok) {
          return envelope(true, raw.status, {
            user: body.user || null,
            expiresAt: body.expiresAt || ''
          }, '');
        }
        const msg = pickMessage(body) || httpMessage(raw.status);
        // 登录失败 ≠ 会话过期：这里不广播 tg:auth-lost
        return envelope(false, raw.status, null, msg, raw.status === 401 ? 'auth' : classify(raw));
      });
    },
    /**
     * QQ 网页授权登录：把站点 Cookie 里的 b2_token 交给本地代理换成 tg_session。
     * 与 login() 同形；凭证无效属「本次登录失败」，不是既有会话过期，
     * 故 noAuthBroadcast=true，避免误广播 tg:auth-lost 把用户静默登出。
     * @param {string} token 站点 b2_token（Bearer JWT）
     * @returns {Promise<Object>} Envelope.data = {user, expiresAt}
     */
    loginWithToken: function (token) {
      return request('/api/loginWithToken', {
        method: 'POST',
        body: { token: String(token || '') },
        timeout: 20000,
        noAuthBroadcast: true
      }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        if (raw.ok && body.ok) {
          return envelope(true, raw.status, {
            user: body.user || null,
            expiresAt: body.expiresAt || ''
          }, '');
        }
        const msg = pickMessage(body) || httpMessage(raw.status);
        return envelope(false, raw.status, null, msg, raw.status === 401 ? 'auth' : classify(raw));
      });
    },
    logout: function () {
      return request('/api/logout', { method: 'POST', body: {} });
    },
    /** 单篇正文（WAF 可能拦截 → 502，上层必须降级不白屏）。 */
    article: function (id) {
      return request('/api/article/' + encodeURIComponent(String(id || '')), { timeout: 20000 })
        .then(function (raw) {
          if (raw.status === 0) return raw;
          const body = raw.data || {};
          if (raw.ok && body.ok && body.article) return envelope(true, raw.status, body.article, '');
          return envelope(false, raw.status || 502, null, pickMessage(body) || '正文抓取失败', classify(envelope(false, raw.status, body, pickMessage(body))));
        });
    },
    /** 作者页（本地索引缺失时的兜底）。 */
    author: function (key) {
      return request('/api/author/' + encodeURIComponent(String(key || '')), { timeout: 20000 })
        .then(function (raw) {
          if (raw.status === 0) return raw;
          const body = raw.data || {};
          if (raw.ok && body.ok) return envelope(true, raw.status, { author: body.author, posts: body.posts || [] }, '');
          return envelope(false, raw.status || 502, null, pickMessage(body) || '作者信息没加载出来', classify(raw));
        });
    },
    /** 增量同步。 */
    sync: function (after, limit) {
      const query = '?after=' + encodeURIComponent(String(after || '')) + '&limit=' + String(limit || 20);
      return request('/api/sync' + query, { timeout: 20000 }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        if (raw.ok && body.ok) return envelope(true, raw.status, body, '');
        return envelope(false, raw.status || 502, null, pickMessage(body) || '同步失败', classify(raw));
      });
    },
    /**
     * TTS 能力探测。
     * 404（Android 壳未知路由）与 ok:false（未安装 edge-tts）都要能区分，故不走 call 归一。
     */
    ttsStatus: function () {
      return request('/api/tts/status', { timeout: 6000 }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        const ok = raw.status === 200 && body.ok !== false;
        return envelope(ok, raw.status, body, pickMessage(body) || (ok ? '' : '语音服务不可用'), ok ? '' : 'engine');
      });
    },
    /**
     * 读取当前账号的转生码（原生代理缓存 30 分钟，失败带 reason 且 HTTP 200）。
     *
     * Envelope.data 由「字符串」升级为对象 `{code, stale, cached}`：
     *   code   转生码字符串（取不到为空串）
     *   stale  true = 代理只拿到了本地旧值（本次没取到最新），**不得当作当前值展示**
     *   cached true = 命中了 30 分钟内的新鲜缓存（允许正常展示）
     * 之所以保留标记：旧实现只取 code，把 stale 旧码当成了当前值展示，
     * 用户就会看到「转生码和网站不一致」。原则是「站点即真源，不拿过期缓存冒充当前值」。
     * @param {boolean} [force] true = 跳过代理缓存强制重新解析
     *   （用户手动点「重新获取并复制转生码」必须传 true）
     */
    rebirthCode: function (force) {
      const path = '/api/rebirth-code' + (force ? '?force=1' : '');
      return request(path, { timeout: 20000 }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        const code = body.code ? String(body.code) : '';
        const stale = body.stale === true;
        const cached = body.cached === true;
        // stale 旧值不算成功：即使代理漏了 ok:false，这里也按失败处理
        const ok = !!body.ok && !!code && !stale;
        return envelope(
          ok,
          raw.status,
          { code: ok || stale ? code : '', stale: stale, cached: cached },
          body.message || (ok ? '' : (stale ? '转生码可能已过期，请点击重新获取' : '暂时取不到转生码')),
          body.reason || (ok ? '' : (stale ? 'stale' : classify(raw)))
        );
      });
    },
    /**
     * 预加载本地 TTS 模型（登录成功后 fire-and-forget 调用）。
     * 原生端立即返回，模型在后台线程加载；不阻塞 UI，失败也静默降级。
     */
    ttsPreload: function () {
      return request('/api/tts/preload', { method: 'POST', timeout: 3000 }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        return envelope(raw.status === 200 && body.ok !== false, raw.status, body, '', '');
      });
    },
    /**
     * 合成一段语音（POST JSON，音频以 blob 返回）。
     * @param {{text:string, voice:string, rate:number}} params
     * @param {AbortSignal} [signal]
     */
    tts: function (params, signal) {
      const p = params || {};
      return request('/api/tts', {
        method: 'POST',
        body: { text: String(p.text || ''), voice: String(p.voice || ''), rate: Number(p.rate) || 1 },
        binary: true,
        // 3.0.5：LOW 档首选云端合成，CloudRun 冷启动可能超过 30s；
        // 这里放宽到 60s，原生侧本地/云端失败会更快返回错误，不会白等。
        timeout: 60000,
        signal: signal
      }).then(function (raw) {
        if (raw.ok) return raw;
        return envelope(false, raw.status || 503, null, raw.message || '音频合成失败', raw.reason || 'engine');
      });
    },
    /**
     * WP 原生接口最小透传（评论提交兼容链 B 步使用）。
     * @param {{path:string, method?:string, body?:*}} opts
     */
    wp: function (opts) {
      const o = opts || {};
      return request('/api/wp', {
        method: 'POST',
        body: { path: String(o.path || ''), method: String(o.method || 'GET'), body: o.body || {} }
      }).then(function (raw) {
        if (raw.status === 0) return raw;
        const body = raw.data || {};
        const status = Number(body.status) || raw.status;
        if (raw.ok && body.ok && status < 400) return envelope(true, status, body.data, '');
        const msg = pickMessage(body) || pickMessage(body.data) || httpMessage(status);
        const finalStatus = /请先登录|未登录/.test(msg) ? 401 : status;
        return envelope(false, finalStatus, body.data, msg, classify(envelope(false, finalStatus, null, msg)));
      });
    },
    /**
     * T05 站点多类型搜索（拓展包门控）。
     *
     * 实测结论（docs/FEATURES1-DESIGN-2026-12-15.md Q3）：
     *   GET wp/v2/search  一次覆盖 post / circle / infomation
     *   GET wp/v2/users   补 user 类
     *   POST 这两条分别 404 / 400，故必须走 api.wp({method:'GET'})。
     * 代理只扩白名单不改转发；归一化 / 去重在 js/search.js 完成。
     *
     * 关闭态直接返回空信封，**不发任何请求**（双保险，即使入口被绕过也安全）。
     * @param {string} kw
     * @param {number} [page]
     * @returns {Promise<Object>} Envelope.data = {posts:Array, users:Array, errors:string[]}
     */
    search: function (kw, page) {
      if (!TG.addon || typeof TG.addon.on !== 'function' || !TG.addon.on()) {
        return Promise.resolve(envelope(false, 403, { posts: [], users: [], errors: [] },
          '拓展功能未开启', 'addon'));
      }
      const key = String(kw == null ? '' : kw).trim();
      if (!key) {
        return Promise.resolve(envelope(false, 400, { posts: [], users: [], errors: [] },
          '搜索词为空', 'param'));
      }
      const p = Number(page) > 0 ? Math.floor(Number(page)) : 1;
      const errors = [];
      const jobs = [
        api.wp({ path: 'wp/v2/search', method: 'GET',
          body: { search: key, per_page: 20, page: p } }),
        api.wp({ path: 'wp/v2/users', method: 'GET',
          body: { search: key, per_page: 20 } })
      ];
      return Promise.all(jobs).then(function (res) {
        const site = res[0] || envelope(false, 0, null, '', 'network');
        const users = res[1] || envelope(false, 0, null, '', 'network');
        if (!site.ok) errors.push(site.message || '内容搜索失败');
        if (!users.ok) errors.push(users.message || '用户搜索失败');
        const data = {
          posts: site.ok && Array.isArray(site.data) ? site.data : [],
          users: users.ok && Array.isArray(users.data) ? users.data : [],
          errors: errors
        };
        return envelope(site.ok || users.ok, 200, data, '', '');
      }).catch(function () {
        return envelope(false, 0, { posts: [], users: [], errors: ['搜索服务暂不可用'] },
          '搜索服务暂不可用', 'network');
      });
    },
    /**
     * 日历签到（T01 契约）。
     * 两条路由都返回 {ok, data, reason, message}；这里归一成统一 Envelope，
     * 使上层拿到的 env.data 直接是 calendarVM / 补签结果，无需再剥一层。
     * 401/拿不到站点历史均不广播 tg:auth-lost（对齐 READ_ONLY_ENDPOINTS）。
     */
    calendar: {
      /** @param {string} sm YYYY-MM */
      month: function (sm) {
        return request('/api/calendar', {
          method: 'POST',
          body: { sm: String(sm || '') },
          timeout: 20000,
          noAuthBroadcast: true
        }).then(function (raw) {
          if (raw.status === 0) return raw;
          const body = raw.data || {};
          // 业务性降级（available:false）仍是 HTTP 200 + ok:true，正常透传 data。
          if (raw.ok && body.ok !== false && body.data) {
            return envelope(true, raw.status, body.data, '');
          }
          return envelope(
            false,
            raw.status,
            body.data || null,
            pickMessage(body) || '日历数据加载失败',
            body.reason || (raw.status === 401 ? 'auth' : classify(raw))
          );
        });
      },
      /** @param {string} d YYYY-MM-DD @param {string} [sm] YYYY-MM */
      sign: function (d, sm) {
        const date = String(d || '');
        return request('/api/calendar-sign', {
          method: 'POST',
          body: { d: date, sm: String(sm || date.slice(0, 7)) },
          timeout: 20000,
          noAuthBroadcast: true
        }).then(function (raw) {
          if (raw.status === 0) return raw;
          const body = raw.data || {};
          if (raw.ok && body.ok === true) {
            return envelope(true, raw.status, body, '');
          }
          // 业务失败（no_card / expired / failed）由代理以 HTTP 200 + ok:false 返回，
          // 保留 reason 供日历模块给出准确文案，绝不在本地乐观标记已签。
          const ok = raw.ok && body.ok !== false;
          return envelope(
            ok,
            raw.status,
            body,
            pickMessage(body) || '补签失败',
            body.reason || (ok ? '' : 'failed')
          );
        });
      }
    },
    classify: classify,
    envelope: envelope,
    pickMessage: pickMessage
  };

  TG.api = api;
})(window.TG = window.TG || {});
