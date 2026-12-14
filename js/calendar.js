/**
 * calendar.js — 日历签到视图（TG.calendar）
 *
 * 设计契约（docs/CALENDAR-DESIGN-2026-12-14.md §3.1）：
 *   calendarVM = {
 *     sm, available, reason,
 *     days: [{date:'YYYY-MM-DD', status:'sign'|'miss'|'future'|'empty', cardable, today}],
 *     cards, streak, nonce, ajax, fetchedAt, stale, expired
 *   }
 *
 * 数据诚实原则：
 *   · 所有格子状态、补签卡数、连续天数都来自站点（经代理解析为 calendarVM）；
 *   · available=false 时不渲染任何格子，只显示「无法同步站点签到历史」，绝不伪造；
 *   · 补签成功后重新拉取日历（不做本地乐观标记）；
 *   · 离线优先用缓存并标注 stale/expired，无缓存显示「尚未同步签到数据」。
 *
 * 依赖：TG.util / TG.ui / TG.api / TG.store / TG.state / TG.bus / TG.env / TG.toast。
 * 原生 IIFE + TG 命名空间，零新增第三方依赖。
 */
(function (TG) {
  'use strict';

  const U = TG.util;
  const esc = U.esc;
  const ui = TG.ui;

  /** 星期表头：与既有 daysGridHTML 的 WEEK 一致（周日为首列）。 */
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

  /** TG.store 会自动加 tg_ 前缀，故逻辑键 'calendar:<sm>' → localStorage 'tg_calendar:<sm>'。 */
  const CACHE_PREFIX = 'calendar:';
  const CACHE_INDEX_KEY = 'calendar:index';
  const MAX_CACHE_MONTHS = 12;
  const STALE_MS = 10 * 60 * 1000;
  const EXPIRED_MS = 24 * 3600 * 1000;
  /** 仅可查看/补签最近 365 天（P0-4 / AC-4 / AC-5）。 */
  const RANGE_DAYS = 365;

  const STATUS = { SIGN: 'sign', MISS: 'miss', FUTURE: 'future', EMPTY: 'empty' };
  const SM_RE = /^(\d{4})-(\d{1,2})$/;
  const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

  /** 当前展示月份（YYYY-MM）；空串表示尚未初始化。 */
  let calMonth = '';
  /** 当前选中的格子日期（YYYY-MM-DD），用于信息面板。 */
  let selectedDate = '';
  /** 是否展示补签规则文案。 */
  let showingRules = false;
  /** 待二次确认的补签日期；空串表示没有待确认项。 */
  let confirmDate = '';
  /** 同一 sm 的并发请求去重：{sm: Promise}。 */
  const inflight = Object.create(null);

  /* ------------------------------------------------------------------ 工具 */

  function pad2(n) {
    const v = Number(n) || 0;
    return v < 10 ? '0' + v : String(v);
  }

  /** STATUS 的对象键为常量名，这里是唯一的状态值校验点。 */
  function validStatus(value) {
    return value === STATUS.SIGN || value === STATUS.MISS ||
      value === STATUS.FUTURE || value === STATUS.EMPTY;
  }

  function cacheKey(sm) {
    return CACHE_PREFIX + sm;
  }

  /** 默认月份 = 本地当月；与 U.today() 同源，避免时区偏差。 */
  function currentSM() {
    if (SM_RE.test(calMonth)) return calMonth;
    calMonth = String(U.today() || '').slice(0, 7);
    return calMonth;
  }

  /** 月份偏移：-1 / +1。 */
  function shiftSM(sm, delta) {
    const m = SM_RE.exec(sm || '');
    if (!m) return sm;
    const d = new Date(Number(m[1]), Number(m[2]) - 1 + Number(delta || 0), 1);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
  }

  /** 下界：今天往前 365 天所在月；上界：当月（未来月份不可查看）。 */
  function lowerBoundSM() {
    const d = new Date();
    d.setDate(d.getDate() - RANGE_DAYS);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
  }

  function inRange(sm) {
    if (!SM_RE.test(sm || '')) return false;
    const upper = String(U.today() || '').slice(0, 7);
    return sm >= lowerBoundSM() && sm <= upper;
  }

  function monthTitle(sm) {
    const m = SM_RE.exec(sm || '');
    if (!m) return '签到日历';
    return m[1] + ' 年 ' + Number(m[2]) + ' 月';
  }

  function statusText(day) {
    const d = day || {};
    if (d.status === STATUS.SIGN) return '已签到';
    if (d.status === STATUS.MISS) return d.cardable ? '漏签，可补签' : '漏签';
    if (d.status === STATUS.FUTURE) return '未来日期';
    return '未同步';
  }

  /* ------------------------------------------------------------ 缓存与 VM */

  /** 构造「无真实数据」VM：available 恒 false，禁止渲染格子。 */
  function emptyVM(sm, reason) {
    return {
      sm: sm || currentSM(),
      available: false,
      reason: String(reason || 'no_cache'),
      days: [],
      cards: 0,
      streak: 0,
      nonce: '',
      ajax: '',
      fetchedAt: '',
      stale: false,
      expired: false
    };
  }

  /** 读缓存并按 fetchedAt 重算 stale / expired（与 missionVM 同阈值）。 */
  function readCache(sm) {
    const vm = TG.store.get(cacheKey(sm), null);
    if (!vm || typeof vm !== 'object' || !Array.isArray(vm.days)) return null;
    const at = Date.parse(String(vm.fetchedAt || '')) || 0;
    const age = at ? Date.now() - at : Infinity;
    return Object.assign({}, vm, {
      stale: age > STALE_MS,
      expired: age > EXPIRED_MS
    });
  }

  /** 写缓存并最多保留最近 12 个月，超出淘汰最旧。 */
  function writeCache(sm, vm) {
    TG.store.set(cacheKey(sm), vm);
    const raw = TG.store.get(CACHE_INDEX_KEY, []);
    const list = (Array.isArray(raw) ? raw : []).filter(function (x) {
      return x !== sm && SM_RE.test(String(x || ''));
    });
    list.push(sm);
    list.sort();
    while (list.length > MAX_CACHE_MONTHS) {
      const old = list.shift();
      TG.store.del(cacheKey(old));
    }
    TG.store.set(CACHE_INDEX_KEY, list);
  }

  /** 把代理返回的 data 归一成 §3.1 契约；缺字段给安全默认值，不改变站点真值。 */
  function normalizeVM(raw, sm) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const days = (Array.isArray(src.days) ? src.days : []).map(function (item) {
      const d = item && typeof item === 'object' ? item : {};
      const status = validStatus(d.status) ? d.status : STATUS.EMPTY;
      return {
        date: typeof d.date === 'string' ? d.date : '',
        status: status,
        cardable: d.cardable === true,
        today: d.today === true
      };
    });
    const fetchedAt = typeof src.fetchedAt === 'string' && src.fetchedAt
      ? src.fetchedAt : U.nowISO();
    const at = Date.parse(fetchedAt) || 0;
    const age = at ? Date.now() - at : Infinity;
    return {
      sm: typeof src.sm === 'string' && src.sm ? src.sm : sm,
      // available 只信任代理的显式 true；拿不到历史一律不伪造格子。
      available: src.available === true,
      reason: typeof src.reason === 'string' ? src.reason : '',
      days: days,
      cards: U.num(src.cards) || 0,
      streak: U.num(src.streak) || 0,
      nonce: typeof src.nonce === 'string' ? src.nonce : '',
      ajax: typeof src.ajax === 'string' ? src.ajax : '',
      fetchedAt: fetchedAt,
      stale: src.stale === true || age > STALE_MS,
      expired: src.expired === true || age > EXPIRED_MS
    };
  }

  /** 只重画「我的」视图（不触发网络）；profile 未挂载时静默跳过。 */
  function renderView() {
    if (!TG.profile || typeof TG.profile.update !== 'function') return;
    try {
      TG.profile.update();
    } catch (err) {
      // 视图重绘失败不应中断数据链路（例如 profile 尚未 mount）。
    }
  }

  /* -------------------------------------------------------------- 数据加载 */

  /**
   * 拉取指定月份日历。
   * @param {string} [sm] YYYY-MM，缺省为当前展示月
   * @param {boolean} [force] true=跳过新鲜缓存回源
   * @returns {Promise<Object>} calendarVM
   */
  function load(sm, force) {
    const target = sm && SM_RE.test(sm) ? sm : currentSM();
    calMonth = target;

    const cached = readCache(target);
    if (!force && !TG.env.online()) {
      const vm = cached || emptyVM(target, 'offline');
      TG.state.set({ calendar: vm });
      TG.bus.emit('tg:calendar', vm);
      renderView();
      return Promise.resolve(vm);
    }
    if (!force && cached && cached.available && !cached.stale && !cached.expired) {
      TG.state.set({ calendar: cached });
      renderView();
      return Promise.resolve(cached);
    }
    if (inflight[target]) return inflight[target];

    const p = TG.api.calendar.month(target).then(function (env) {
      let vm;
      if (env && env.ok && env.data) {
        vm = normalizeVM(env.data, target);
      } else {
        const reason = env && env.reason === 'network' ? 'offline' : 'no_site_cookie';
        vm = cached || emptyVM(target, reason);
      }
      if (vm.available) writeCache(target, vm);
      TG.state.set({ calendar: vm });
      TG.bus.emit('tg:calendar', vm);
      renderView();
      return vm;
    }).catch(function () {
      const vm = cached || emptyVM(target, 'offline');
      TG.state.set({ calendar: vm });
      TG.bus.emit('tg:calendar', vm);
      renderView();
      return vm;
    }).then(function (vm) {
      delete inflight[target];
      return vm;
    });
    inflight[target] = p;
    return p;
  }

  /* ------------------------------------------------------------------ 渲染 */

  /** 表头：日一二三四五六（不可点击）。 */
  function weekHTML() {
    let cells = '';
    for (let i = 0; i < WEEK.length; i += 1) {
      cells += '<span class="tg-cal__weekcell">' + esc(WEEK[i]) + '</span>';
    }
    return '<div class="tg-cal__week" aria-hidden="true">' + cells + '</div>';
  }

  /**
   * 单格渲染。5 类状态：sign / miss(+cardable) / future / empty，today 为叠加位。
   * future 与 empty 不可点击（无 data-action + disabled），避免误触补签。
   */
  function cellHTML(day) {
    const d = day && typeof day === 'object' ? day : {};
    const status = validStatus(d.status) ? d.status : STATUS.EMPTY;
    const cls = 'tg-cal__cell is-' + status +
      (d.cardable === true ? ' is-cardable' : '') +
      (d.today === true ? ' is-today' : '');
    if (status === STATUS.EMPTY) {
      return '<span class="' + cls + '" aria-hidden="true"></span>';
    }
    const num = DATE_RE.test(d.date || '') ? Number(d.date.slice(8, 10)) : '';
    const clickable = status === STATUS.SIGN || status === STATUS.MISS;
    const attrs = clickable
      ? ' type="button" data-action="cal-cell" data-d="' + esc(d.date) + '"'
      : ' type="button" disabled aria-disabled="true"';
    const mark = status === STATUS.SIGN ? '✓' : (status === STATUS.MISS && d.cardable ? '补' : '');
    return '<button' + attrs + ' class="' + cls + '" title="' + esc(d.date + ' · ' + statusText(d)) + '"' +
      ' aria-label="' + esc(d.date + ' · ' + statusText(d)) + '">' +
      '<span class="tg-cal__num">' + num + '</span>' +
      (mark ? '<span class="tg-cal__mark">' + esc(mark) + '</span>' : '') +
      (d.today === true ? '<span class="tg-cal__todaydot"></span>' : '') +
      '</button>';
  }

  /** 依 days 数组排布；若首格不是空占位，按首日星期补齐（月初空位）。 */
  function buildCells(vm) {
    const days = vm && Array.isArray(vm.days) ? vm.days.slice() : [];
    const first = days.find(function (d) { return d && d.date; });
    // 仅当首格本身就是首个真实日期（没有前导空位）时才补齐；避免重复补位。
    if (first && DATE_RE.test(first.date) && days[0].date === first.date) {
      const lead = new Date(first.date + 'T00:00:00').getDay();
      for (let i = 0; i < lead; i += 1) {
        days.unshift({ date: '', status: STATUS.EMPTY, cardable: false, today: false });
      }
    }
    return days;
  }

  /** 顶部统计：补签卡 / 连续天数（全部站点值，App 不本地增减）。 */
  function statsHTML(vm) {
    return '<div class="tg-cal__stats">' +
      '<span>补签卡 <b class="tg-cal__cards">' + (U.num(vm.cards) || 0) + '</b> 张</span>' +
      '<span class="tg-cal__sep">·</span>' +
      '<span>已连续签到 <b class="tg-cal__streak">' + (U.num(vm.streak) || 0) + '</b> 天</span>' +
      '</div>';
  }

  /** 通知条：无历史 / 过期 / 离线，全部不渲染格子。 */
  function noticeHTML(vm, st) {
    const reason = String(vm.reason || '');
    const expired = vm.expired === true || (st && st.expired === true);
    if (expired) {
      return '<div class="tg-cal__notice is-expired">缓存已超过 24 小时' +
        '<button type="button" class="tg-cal__relink" data-action="cal-reload">联网刷新</button>' +
        '</div>';
    }
    if (reason === 'offline' || (!vm.fetchedAt && !TG.env.online())) {
      return '<div class="tg-cal__notice">尚未同步签到数据 · 联网后可查看</div>';
    }
    if (reason === 'no_site_cookie') {
      return '<div class="tg-cal__notice">无法同步站点签到历史 · 仅显示本地记录</div>';
    }
    if (reason === 'no_cache') {
      return '<div class="tg-cal__notice">尚未同步签到数据</div>';
    }
    if (reason === 'out_of_range') {
      return '<div class="tg-cal__notice">仅可查看最近 365 天</div>';
    }
    return '<div class="tg-cal__notice">无法同步站点签到历史 · 仅显示本地记录</div>';
  }

  /** 格子信息面板 + 补签入口（仅漏签可补日期提供）。 */
  function infoHTML(vm) {
    if (!selectedDate || !vm || !vm.available) return '';
    const day = (Array.isArray(vm.days) ? vm.days : []).find(function (d) {
      return d && d.date === selectedDate;
    });
    if (!day || day.status === STATUS.EMPTY) return '';
    const busy = TG.state.get('calBusy') === true;
    let html = '<div class="tg-cal__info"><span class="tg-cal__infodate">' +
      esc(selectedDate + ' · ' + statusText(day)) + '</span>';
    if (day.status === STATUS.MISS && day.cardable) {
      if (confirmDate === selectedDate) {
        html += '<div class="tg-cal__confirm">用 1 张补签卡补签 ' + esc(selectedDate) + '？' +
          '<button type="button" class="tg-cal__yes" data-action="cal-sign-confirm"' +
          (busy ? ' disabled aria-disabled="true"' : '') + '>' +
          (busy ? '补签中…' : '确认补签') + '</button>' +
          '<button type="button" class="tg-cal__no" data-action="cal-sign-cancel"' +
          (busy ? ' disabled aria-disabled="true"' : '') + '>取消</button>' +
          '</div>';
      } else {
        html += '<button type="button" class="tg-cal__sign" data-action="cal-sign" data-d="' +
          esc(selectedDate) + '"' + (busy ? ' disabled aria-disabled="true"' : '') + '>' +
          (busy ? '补签中…' : '补签') + '</button>';
      }
    }
    return html + '</div>';
  }

  /** 补签规则文案（只读展示，取自站点原文，不参与计算）。 */
  function rulesHTML() {
    if (!showingRules) return '';
    return '<div class="tg-cal__rules">补签规则：每月首次签到得 1 张补签卡；补签卡有效期 90 天；' +
      '可补最近 365 天内的漏签；补签 7 天内的日期才参与连签奖励。</div>';
  }

  /**
   * 月历渲染入口（profile.dataPanelHTML 调用）。
   * @param {Object} vm calendarVM（来自 TG.state.get('calendar')）
   * @param {{stale?:boolean, expired?:boolean}} [st] missionVM 的降级标记
   * @returns {string} HTML 片段
   */
  function monthHTML(vm, st) {
    const model = vm && typeof vm === 'object' ? vm : emptyVM(currentSM(), 'no_cache');
    if (!SM_RE.test(model.sm || '')) model.sm = currentSM();

    let body;
    // 过期 (>24h) 优先于 available：即使有格子也不拿过期数据冒充当前状态。
    if (model.expired === true || (st && st.expired === true)) {
      body = noticeHTML(model, st) + rulesHTML();
    } else if (model.available === true) {
      const staleHint = (model.stale || (st && st.stale))
        ? '<div class="tg-cal__stale">离线数据 · 更新于 ' +
          esc(U.fmtHM(model.fetchedAt) || '—') + '</div>'
        : '';
      let cells = '';
      buildCells(model).forEach(function (day) {
        cells += cellHTML(day);
      });
      body = statsHTML(model) + staleHint +
        weekHTML() +
        '<div class="tg-cal__grid" role="grid">' + cells + '</div>' +
        infoHTML(model) + rulesHTML();
    } else {
      body = noticeHTML(model, st) + rulesHTML();
    }

    const prevOK = inRange(shiftSM(model.sm, -1));
    const nextOK = inRange(shiftSM(model.sm, 1));
    return '<div class="tg-cal">' +
      '<div class="tg-cal__head">' +
        '<button type="button" class="tg-cal__nav" data-action="cal-prev" aria-label="上一月"' +
          (prevOK ? '' : ' disabled aria-disabled="true"') + '>‹</button>' +
        '<span class="tg-cal__title">' + esc(monthTitle(model.sm)) + '</span>' +
        '<button type="button" class="tg-cal__nav" data-action="cal-next" aria-label="下一月"' +
          (nextOK ? '' : ' disabled aria-disabled="true"') + '>›</button>' +
        '<button type="button" class="tg-cal__today" data-action="cal-today">本月</button>' +
        '<button type="button" class="tg-cal__rulebtn" data-action="cal-rules">补签规则</button>' +
      '</div>' + body + '</div>';
  }

  /* ------------------------------------------------------------------ 补签 */

  /**
   * 补签：二次确认由 infoHTML 完成；成功后重新拉日历，不本地改格子/卡数。
   * @param {string} d YYYY-MM-DD
   * @returns {Promise<Object>} Envelope-like {ok, reason?, message?}
   */
  function sign(d) {
    const date = String(d || '');
    if (!DATE_RE.test(date)) return Promise.resolve({ ok: false, reason: 'param', message: '日期不合法' });
    if (TG.state.get('calBusy') === true) {
      return Promise.resolve({ ok: false, reason: 'busy', message: '补签中，请稍候' });
    }
    const sm = date.slice(0, 7);
    TG.state.set({ calBusy: true });
    renderView();

    return TG.api.calendar.sign(date, sm).then(function (env) {
      TG.state.set({ calBusy: false });
      if (!env || !env.ok) {
        const reason = (env && env.reason) || 'failed';
        let message = (env && env.message) || '补签失败';
        if (reason === 'no_card') message = '补签卡不足，请到网站兑换';
        if (reason === 'expired') message = '该日期已超过可补签范围';
        TG.toast(message, 'warn');
        renderView();
        return { ok: false, reason: reason, message: message };
      }
      TG.toast('补签成功，正在同步签到记录…');
      confirmDate = '';
      selectedDate = '';
      // 积分/连续天数同源刷新（skipCalendar 避免重复拉取，日历由下方 load 统一回源）。
      if (TG.social && TG.social.mission && typeof TG.social.mission.refresh === 'function') {
        Promise.resolve(TG.social.mission.refresh(true, { skipCalendar: true })).catch(function () { /* 同源刷新失败不影响日历刷新 */ });
      }
      return load(sm, true).then(function () {
        return { ok: true, reason: '', message: '补签成功' };
      });
    }).catch(function () {
      TG.state.set({ calBusy: false });
      TG.toast('补签失败，请重试', 'warn');
      renderView();
      return { ok: false, reason: 'network', message: '补签失败，请重试' };
    });
  }

  /* ------------------------------------------------------------------ 事件 */

  ui.on('cal-prev', function () {
    const target = shiftSM(currentSM(), -1);
    if (!inRange(target)) {
      TG.toast('仅可查看最近 365 天', 'warn');
      return;
    }
    selectedDate = '';
    confirmDate = '';
    showingRules = false;
    load(target, false);
  });

  ui.on('cal-next', function () {
    const target = shiftSM(currentSM(), 1);
    if (!inRange(target)) {
      TG.toast('仅可查看最近 365 天', 'warn');
      return;
    }
    selectedDate = '';
    confirmDate = '';
    showingRules = false;
    load(target, false);
  });

  ui.on('cal-today', function () {
    const target = String(U.today() || '').slice(0, 7);
    selectedDate = '';
    confirmDate = '';
    load(target, true);
  });

  ui.on('cal-cell', function (el) {
    const d = String(el && el.getAttribute('data-d') ? el.getAttribute('data-d') : '');
    if (!DATE_RE.test(d)) return;
    selectedDate = d;
    confirmDate = '';
    renderView();
  });

  ui.on('cal-rules', function () {
    showingRules = !showingRules;
    renderView();
  });

  ui.on('cal-sign', function (el) {
    if (TG.state.get('calBusy') === true) return;
    const d = String(el && el.getAttribute('data-d') ? el.getAttribute('data-d') : selectedDate);
    if (!DATE_RE.test(d)) return;
    confirmDate = d;
    selectedDate = d;
    renderView();
  });

  ui.on('cal-sign-cancel', function () {
    confirmDate = '';
    renderView();
  });

  ui.on('cal-sign-confirm', function () {
    if (TG.state.get('calBusy') === true) return;
    const d = confirmDate;
    if (!d) return;
    sign(d);
  });

  ui.on('cal-reload', function () {
    load(currentSM(), true);
  });

  TG.calendar = {
    monthHTML: monthHTML,
    cellHTML: cellHTML,
    load: load,
    sign: sign,
    /** 当前展示月份（供 social.js 联动刷新）。 */
    current: function () {
      return currentSM();
    },
    /** 显式切换展示月份（不触发网络，由调用方决定 load）。 */
    setMonth: function (sm) {
      if (SM_RE.test(sm || '')) calMonth = sm;
    },
    /** 只读访问当前 VM（数据诚实：调用方不得就地修改）。 */
    vm: function () {
      return TG.state.get('calendar') || null;
    },
    STATUS: STATUS,
    CACHE_PREFIX: CACHE_PREFIX,
    RANGE_DAYS: RANGE_DAYS
  };
})(window.TG = window.TG || {});
