#!/usr/bin/env node
/**
 * compose_circle_comment_fix_check.js — 发帖圈子列表 / 对应帖子评论修复的静态回归。
 *
 * 与 compose_circle_comment_browser_check.js（真实 Edge + CDP）互补：
 * 本文件锁住三处前端副本一致性与代理白名单，防止后续改动把修复回退。
 *
 * 用法：node tests/compose_circle_comment_fix_check.js
 * 退出码：0 全绿；1 有断言失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const COPIES = [
  path.join(ROOT, 'js'),
  path.join(ROOT, 'web', 'js'),
  path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public', 'js'),
];

/** @param {string} file */
function read(file) {
  return fs.readFileSync(file, 'utf8');
}

/** @param {string} file */
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const checks = [];

/** @param {string} name @param {boolean} ok */
function check(name, ok) {
  checks.push({ name, ok: !!ok });
}

function main() {
  for (const name of ['compose.js', 'social.js', 'api.js']) {
    const hashes = COPIES.map((dir) => sha256(path.join(dir, name)));
    check(`${name} 三处 sha256 一致`, hashes.every((h) => h === hashes[0]));
  }

  for (const dir of COPIES) {
    const tag = dir.replace(ROOT + path.sep, '');
    const compose = read(path.join(dir, 'compose.js'));
    const api = read(path.join(dir, 'api.js'));
    const social = read(path.join(dir, 'social.js'));

    check(`${tag}/compose.js 有公开只读接口匿名重试`,
      compose.includes('function readCircleEndpoint') &&
      compose.includes("{ anonymous: true }") &&
      compose.includes("readCircleEndpoint('getAllCircleData'") &&
      compose.includes("readCircleEndpoint('getCurrentUserCircleData'"));
    check(`${tag}/compose.js 支持 circles 字典和双层 data`,
      compose.includes('const preferred = payload.list || payload.data || payload.circles || payload.rows;') &&
      compose.includes("Object.keys(value.circles).map(function (k) { return value.circles[k]; })") &&
      compose.includes("{ code: 'user_error'") === false);
    check(`${tag}/compose.js 失败时用缓存而非直接红框`,
      compose.includes('if (!circles.length && Array.isArray(cached) && cached.length)') &&
      compose.includes('if (Array.isArray(cached) && cached.length) {\n        circles = cached;'));
    check(`${tag}/api.js 已把 getCurrentUserCircleData 列为只读`,
      /READ_ONLY_ENDPOINTS[\s\S]{0,700}getCurrentUserCircleData: 1/.test(api));
    check(`${tag}/api.js 透传 anonymous 标记`,
      api.includes('if (options.anonymous === true) payload.anonymous = true;'));
    check(`${tag}/social.js 兜底按整页判断是否还有评论`,
      social.includes('per_page: COMMENT_PAGE_SIZE') &&
      social.includes('hasMore: list.length >= COMMENT_PAGE_SIZE'));
  }

  const server = read(path.join(ROOT, 'server.py'));
  check('server.py 匿名白名单含 getCurrentUserCircleData',
    /ANON_ENDPOINTS = frozenset\(\{[\s\S]*?"getCurrentUserCircleData",/.test(server));
  check('server.py 匿名放行 wp/v2/comments GET',
    /WP_PUBLIC_GET_PATHS = frozenset\(\{[^}]*"wp\/v2\/comments"/.test(server));
  check('server.py 200 响应不因登录文案误判 auth',
    server.includes('authish = code in _AUTH_CODES or (') &&
    server.includes('status in (401, 403) and bool(_AUTH_PAT.search(msg) or _EXPIRED_PAT.search(msg))'));
  check('server.py /api/call 支持 anonymous 标记',
    server.includes('force_anonymous = body.pop("anonymous", False) is True') &&
    server.includes('token = "" if force_anonymous else (self.token() or "")'));

  const router = read(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'talkghost', 'reader', 'proxy', 'Router.kt'));
  check('Router.kt 匿名白名单含 getCurrentUserCircleData',
    /private val ANON_ENDPOINTS = setOf\([\s\S]*?"getCurrentUserCircleData",/.test(router));
  check('Router.kt 匿名放行 wp/v2/comments GET',
    /WP_PUBLIC_GET_PATHS = setOf\("wp\/v2\/categories", "wp\/v2\/comments"\)/.test(router));
  // 2026-12-11：authish 已拆成 expired（真过期）/ wantsLogin（泛泛请先登录）。
  // 泛泛「请先登录」不再判 auth（避免发评论掉登录死循环），断言按新语义校验。
  check('Router.kt 200 响应不因登录文案误判 auth',
    router.includes('val expired = code in AUTH_CODES || EXPIRED_PAT.containsMatchIn(message)') &&
    router.includes('val wantsLogin = AUTH_PAT.containsMatchIn(message)') &&
    router.includes('wantsLogin -> "forbidden"'));
  check('Router.kt /api/call 支持 anonymous 标记',
    router.includes('val forceAnonymous = body.optBoolean("anonymous") == true') &&
    router.includes('val token = if (forceAnonymous) "" else entry?.token.orEmpty()'));

  // curl 抓到的站点真源样本：摊平后 25 个圈，评论 18 条（分页参数被忽略）
  const circles = JSON.parse(read(path.join(__dirname, 'fixtures', 'compose_circles_real.json')));
  const circleCount = (circles.list || []).reduce((n, g) => n + (g.list || []).length, 0);
  check('真实样本：getAllCircleData 25 个圈（6 组）', circleCount === 25 && circles.list.length === 6);
  const comments = JSON.parse(read(path.join(__dirname, 'fixtures', 'article_comments_18_real.json')));
  const loggedInAll = JSON.parse(read(path.join(__dirname, 'fixtures', 'loggedin_getAllCircleData_real.json')));
  const loggedInMe = JSON.parse(read(path.join(__dirname, 'fixtures', 'loggedin_getCurrentUserCircleData_real.json')));
  check('真实登录态样本：getAllCircleData 仍是 tags/list 且 25 圈',
    Array.isArray(loggedInAll.list) && loggedInAll.list.length === 6 &&
    loggedInAll.list.reduce((n, g) => n + (g.list || []).length, 0) === 25);
  check('真实登录态样本：circles 是 id 字典且带 in_circle 标记',
    !Array.isArray(loggedInMe.circles) && Object.keys(loggedInMe.circles).length >= 2 &&
    Object.values(loggedInMe.circles).every((c) => c && c.id && typeof c.in_circle === 'boolean'));
  const browserCheck = read(path.join(__dirname, 'compose_circle_comment_browser_check.js'));
  check('浏览器回归含真实登录态场景与旧实现反证',
    browserCheck.includes("scenario === 'circles_real_loggedin'") &&
    browserCheck.includes('oldCodeProof') &&
    browserCheck.includes('forEach is not a function'));
  check('真实样本：getCommentList 一次返回 18 条评论',
    (String(comments.data || '').match(/data-cid=/g) || []).length === 18);

  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed += 1;
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
  }
  console.log(`\nSUMMARY: ${checks.length - failed}/${checks.length} cases passed`);
  console.log('COMPOSE_CIRCLE_COMMENT_FIX_CHECK: ' + (failed ? 'FAIL' : 'PASS'));
  process.exitCode = failed ? 1 : 0;
}

main();
