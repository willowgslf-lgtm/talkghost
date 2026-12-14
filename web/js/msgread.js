/**
 * msgread.js — 消息已读态（本会话唯一实现）。
 *
 * 站点没有「标记已读」端点，本模块只在本会话内存中记录哪些消息已被用户注意到，
 * 并把宫格角标 state.messageUnread 统一归一为：
 *   max(0, 站点 unread 基数 − 本批 rows 中 read==='0' 且已本地读的条数)
 *
 * 约束：
 *   - 唯一允许写 TG.state.messageUnread 的业务模块（profile.js 登出兜底除外）。
 *   - 不碰 DOM、不发网络。
 *   - 幂等：adopt / markRead / markAllRead / clear 都是重算，不做累加扣减。
 *   - Q3 已拍板做跨会话持久化：readIds 从 TG.store 恢复，写操作时整表回写；
 *     调用方零改动。持久化的单位是 keyOf() 产出的稳定键（非数字计数）。
 */
(function (TG) {
  'use strict';

  /** 本地存储逻辑键（TG.store 会自动加 tg_ 前缀）。 */
  const STORE_KEY = 'msg_read_ids';

  /**
   * 从本地存储恢复已读键集合：非数组 / 解析失败一律置空，逐项转字符串并丢弃空值。
   * @returns {Set<string>}
   */
  function loadReadIds() {
    const saved = (TG.store && typeof TG.store.get === 'function')
      ? TG.store.get(STORE_KEY, []) : [];
    const list = Array.isArray(saved) ? saved : [];
    return new Set(list.map(function (key) {
      return String(key == null ? '' : key);
    }).filter(Boolean));
  }

  /** 把整个已读键集合回写本地存储（隐私模式 / 配额失败静默降级为内存态）。 */
  function persist() {
    if (!TG.store || typeof TG.store.set !== 'function') return;
    TG.store.set(STORE_KEY, Array.from(readIds));
  }

  /** 已读键集合（跨会话恢复，本模块唯一可变集合）。 */
  const readIds = loadReadIds();
  /** 当前采纳的消息批次（站点 rows 的原样引用，顺序与渲染一致）。 */
  let adoptedRows = [];
  /** adopt 时按批次构建的「下标 → {base, key}」，仅用于同批重复消息的序号后缀。 */
  let keyByIndex = [];
  /** 站点返回的未读基数。 */
  let baseUnread = 0;

  /**
   * 站点未读判定（沿用 overlays.js 既有口径）。
   * @param {Object} row
   * @returns {boolean}
   */
  function isUnreadRow(row) {
    return !!(row && String(row.read) === '0');
  }

  /**
   * 内容型稳定基键 —— 跨会话持久化单位，刻意不含 date 与绝对下标：
   *   - date.day/time 可能是「今天 / N 分钟前」相对格式，重启必变；
   *   - 绝对 index 会随新消息插入整体位移，重启后已读键全部失配。
   *   1. 站点稳定消息 id（id / msg_id）存在时只用 id —— 绝对稳定；
   *   2. 否则用 post_id + msg 前 40 字 + link + type_text + from.name 组合，
   *      全是消息自身内容，与会话、时间、排序无关。
   * @param {Object} row
   * @returns {string}
   */
  function baseKeyOf(row) {
    const r = row && typeof row === 'object' ? row : {};
    const sid = String(r.id || r.msg_id || '').trim();
    if (sid) return 'm:' + sid;
    const post = r.post && typeof r.post === 'object' ? r.post : {};
    const fromList = Array.isArray(r.from) ? r.from : [];
    const from = fromList.length && fromList[0] && typeof fromList[0] === 'object' ? fromList[0] : {};
    const parts = [
      String(r.post_id == null ? '' : r.post_id).trim(),
      String(r.msg == null ? '' : r.msg).slice(0, 40),
      String(post.link == null ? '' : post.link).trim().slice(0, 120),
      String(r.type_text == null ? '' : r.type_text).slice(0, 20),
      String(from.name == null ? '' : from.name).slice(0, 20)
    ];
    return 'c:' + parts.join('|');
  }

  /**
   * 最终稳定键：基键 + 同批重复序号（仅第 2 条及以后追加 '#dup<n>'）。
   * 序号由 adopt() 按「同基键出现次序」预生成，不依赖绝对下标，因此：
   *   - 同批重复消息仍可逐条区分（data-msg-key 各不相同）；
   *   - 重启后即使新消息插入导致下标位移，同内容消息的序号仍一致，已读态可对齐。
   * 渲染 data-msg-key、单条已读、全读三处共用本函数。
   * @param {Object} row 站点消息行
   * @param {number} [index] 行下标（map 回调天然提供；仅用于取预生成序号）
   * @returns {string}
   */
  function keyOf(row, index) {
    const base = baseKeyOf(row);
    if (typeof index === 'number' && index >= 0) {
      const cached = keyByIndex[index];
      if (cached && cached.base === base) return cached.key;
    }
    return base;
  }

  /**
   * 本批未读中已被本地读掉的条数。
   * @returns {number}
   */
  function countLocalRead() {
    let n = 0;
    for (let i = 0; i < adoptedRows.length; i += 1) {
      if (isUnreadRow(adoptedRows[i]) && readIds.has(keyOf(adoptedRows[i], i))) n += 1;
    }
    return n;
  }

  /**
   * 剩余未读数：clamp ≥ 0，恒为重算结果（幂等）。
   * @returns {number}
   */
  function remaining() {
    return Math.max(0, baseUnread - countLocalRead());
  }

  /**
   * 唯一写 state 的出口。
   * @param {number} n
   * @returns {number} 实际写入值
   */
  function writeState(n) {
    const value = Math.max(0, Number(n) || 0);
    TG.state.set({ messageUnread: value });
    return value;
  }

  /**
   * 给行挂渲染态字段（浅拷贝，不改原始数据）：_readKey / _localRead。
   * @param {Array<Object>} rows
   * @returns {Array<Object>}
   */
  function applyToRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    return list.map(function (row, index) {
      const key = keyOf(row, index);
      const copy = Object.assign({}, row);
      copy._readKey = key;
      copy._localRead = readIds.has(key);
      return copy;
    });
  }

  /**
   * 采纳一批新数据：保存 rows 与站点 unread 基数，重算角标。
   * @param {Array<Object>} rows 站点 rows
   * @param {number|string} unreadValue 站点 unread
   * @returns {number} 剩余未读
   */
  function adopt(rows, unreadValue) {
    adoptedRows = Array.isArray(rows) ? rows.slice() : [];
    // 按同基键出现次序预生成最终 key：重复消息逐条可区分，且不依赖绝对下标。
    const seen = new Map();
    keyByIndex = adoptedRows.map(function (row) {
      const base = baseKeyOf(row);
      const seenCount = seen.get(base) || 0;
      seen.set(base, seenCount + 1);
      return { base: base, key: seenCount === 0 ? base : base + '#dup' + seenCount };
    });
    const n = Number(unreadValue);
    baseUnread = isFinite(n) && n > 0 ? n : 0;
    return writeState(remaining());
  }

  /**
   * 某 key 是否已本地读。
   * @param {string} key
   * @returns {boolean}
   */
  function isRead(key) {
    return readIds.has(String(key == null ? '' : key));
  }

  /**
   * 标记单条已读（幂等）：内存集合变更后整表回写本地存储；重算角标。
   * @param {string} key
   * @returns {number} 剩余未读
   */
  function markRead(key) {
    const k = String(key == null ? '' : key);
    if (!k) return writeState(remaining());
    if (!readIds.has(k)) {
      readIds.add(k);
      persist();
    }
    return writeState(remaining());
  }

  /**
   * 一键已读：把本批所有未读行标已读，角标直接归零；有新增时整表回写本地存储。
   * 同时把基数对齐到已读条数，保证后续 remaining() 也返回 0（按钮态一致）。
   * @returns {number} 0
   */
  function markAllRead() {
    let changed = false;
    for (let i = 0; i < adoptedRows.length; i += 1) {
      if (isUnreadRow(adoptedRows[i])) {
        const key = keyOf(adoptedRows[i], i);
        if (!readIds.has(key)) {
          readIds.add(key);
          changed = true;
        }
      }
    }
    if (changed) persist();
    baseUnread = countLocalRead();
    return writeState(remaining());
  }

  /** 清空会话内已读态 + 删除本地存储 key + 写角标 0（退出登录兜底）。 */
  function clear() {
    readIds.clear();
    adoptedRows = [];
    baseUnread = 0;
    // TG.store 实际签名是 get / set / del（无 remove）；老版本或异常时退回写空数组。
    if (TG.store && typeof TG.store.del === 'function') TG.store.del(STORE_KEY);
    else if (TG.store && typeof TG.store.set === 'function') TG.store.set(STORE_KEY, []);
    writeState(0);
  }

  TG.msgread = {
    keyOf: keyOf,
    adopt: adopt,
    applyToRows: applyToRows,
    isRead: isRead,
    markRead: markRead,
    markAllRead: markAllRead,
    remaining: remaining,
    clear: clear
  };
})(window.TG = window.TG || {});
