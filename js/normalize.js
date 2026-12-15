/**
 * normalize.js — 拓展功能包公共安全工具（T01）。
 *
 * 站点富文本 / HTML 片段一律经本模块提取纯文本，再由调用方用 textContent
 * 或 TG.util.esc() 落到 DOM；**禁止 innerHTML 裸奔站点内容**。
 * 代理层 server.py:strip_tags / Router.kt 只做透传与白名单，不在代理解析业务形状，
 * 因此归一化只在此处实现一份，Kotlin/Python 天然行为一致。
 *
 * 依赖：仅 TG.util（core.js 先于本文件加载），不依赖 ui / api。
 */
(function (TG) {
  'use strict';

  const ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ldquo: '“',
    rdquo: '”',
    lsquo: '‘',
    rsquo: '’',
    hellip: '…',
    mdash: '—',
    ndash: '–',
    middot: '·'
  };

  /** 十进制 / 十六进制 / 命名实体 → 字符（只解常见命名实体，不执行任何脚本）。 */
  function decodeEntities(text) {
    return String(text == null ? '' : text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (all, code) {
      const key = String(code || '').toLowerCase();
      if (key.charAt(0) === '#') {
        const hex = key.charAt(1) === 'x';
        const raw = hex ? key.slice(2) : key.slice(1);
        const n = parseInt(raw, hex ? 16 : 10);
        if (!isFinite(n) || n < 0 || n > 0x10ffff) return '';
        try {
          return String.fromCodePoint(n);
        } catch (err) {
          return '';
        }
      }
      return Object.prototype.hasOwnProperty.call(ENTITIES, key) ? ENTITIES[key] : all;
    });
  }

  /**
   * 去掉 HTML 标签 / 脚本 / 样式，返回纯文本。
   * 优先用 DOMParser（浏览器原生，不会执行 script / 不会加载图片）；
   * 无 DOM 环境（Node 单测）退化为保守正则剥离，保证测试与真机同形。
   * @param {*} html
   * @returns {string}
   */
  // 2026-12-15 公告排版修复：把块级标签先还原成换行，避免 textContent 抹平段落
  // 导致长文连成一条、在窄屏挤成多列乱版。仅增加换行，不改任何文字内容。
  function blockTagsToNewlines(src) {
    return String(src == null ? '' : src)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|ul|ol|h[1-6]|section|article|tr|blockquote|pre|table|header|footer)>/gi, '\n')
      .replace(/<(p|div|li|ul|ol|h[1-6]|section|article|tr|blockquote|pre|table|header|footer)\b[^>]*>/gi, '\n');
  }

  function stripTags(html) {
    const raw = String(html == null ? '' : html);
    if (!raw) return '';
    let text = raw;
    if (typeof DOMParser === 'function' && typeof document !== 'undefined') {
      try {
        // 先在原始 HTML 上把块级标签换成换行，再交给 DOMParser 去标签，
        // 这样 textContent 里的 \n 会被保留，段落结构不丢失。
        const withBreaks = blockTagsToNewlines(raw);
        const doc = new DOMParser().parseFromString(withBreaks, 'text/html');
        const nodes = doc.querySelectorAll('script,style,noscript,iframe,object,embed');
        for (let i = 0; i < nodes.length; i += 1) {
          if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
        }
        text = doc.body ? doc.body.textContent || '' : '';
      } catch (err) {
        text = blockTagsToNewlines(raw)
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]*>/g, ' ');
      }
    } else {
      text = blockTagsToNewlines(raw)
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]*>/g, ' ');
    }
    return decodeEntities(text)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /** 站点任意字段 → 安全纯文本（空值返回 ''，保持诚实空态）。 */
  function safeText(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') {
      if (typeof value.rendered === 'string') return stripTags(value.rendered);
      if (typeof value.text === 'string') return stripTags(value.text);
      return '';
    }
    return stripTags(value);
  }

  /** 取首个连续数字 id，找不到返回 ''（禁止用 0 冒充未知）。 */
  function numId(value) {
    const m = /(\d+)/.exec(String(value == null ? '' : value));
    return m ? m[1] : '';
  }

  /** 端点返回的「干净 JSON」判定：数组，或带 data/list 数组的对象。 */
  function rowsOf(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.list)) return payload.list;
    if (Array.isArray(payload.rows)) return payload.rows;
    return [];
  }

  /**
   * 安全链接校验：只接受绝对 http(s) URL，javascript:/data:/空串/相对路径一律返回 ''。
   * 默认仍只放行 talkghost.com 及子域（原有防钓鱼语义完全不变）；
   * opts.allowExternal=true 时放行任意 http(s) 站点，供任务卡的真实站外跳转使用
   * （设计 Q1：任务 url 可能是站外真实地址，javascript:/空必须不跳转）。
   * @param {*} value
   * @param {{allowExternal?:boolean}} [opts]
   * @returns {string} 合法时返回原 URL，否则 ''
   */
  function safeUrl(value, opts) {
    const url = String(value == null ? '' : value).trim();
    if (!/^https?:\/\//i.test(url)) return '';
    try {
      const u = new URL(url);
      const host = String(u.hostname || '').toLowerCase();
      if (!host) return '';
      if (opts && opts.allowExternal === true) return url;
      if (host === 'talkghost.com' || /\.talkghost\.com$/.test(host)) return url;
    } catch (err) {
      return '';
    }
    return '';
  }

  TG.normalize = {
    stripTags: stripTags,
    safeText: safeText,
    decodeEntities: decodeEntities,
    numId: numId,
    rowsOf: rowsOf,
    safeUrl: safeUrl
  };
})(window.TG = window.TG || {});
