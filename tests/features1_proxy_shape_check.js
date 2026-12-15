#!/usr/bin/env node
/**
 * features1_proxy_shape_check.js — T01 代理白名单双实现镜像检查（零依赖）。
 *
 * Kotlin Router.kt 为权威路径，server.py 为镜像；本检查断言：
 *   1. wp/v2/search / wp/v2/users / wp/v2/pages/<digits> 两边都在总路径白名单里
 *   2. search / users 两边都只放行 GET（POST 实测 404/400）
 *   3. 匿名公开 GET 路径两边一致
 *   4. 鬼市只读接口 ANON_ENDPOINTS 两边一致
 *   5. 转发逻辑（requestRemote / handleWp）未被本轮改动改写
 *
 * 用法：node tests/features1_proxy_shape_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PY = fs.readFileSync(path.join(ROOT, 'server.py'), 'utf8');
const KT = fs.readFileSync(path.join(
  ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'talkghost', 'reader', 'proxy', 'Router.kt'
), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('  PASS ' + name + (detail ? ' — ' + detail : ''));
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

function block(src, start, end) {
  const i = src.indexOf(start);
  if (i < 0) return '';
  const j = end ? src.indexOf(end, i) : src.length;
  return src.slice(i, j < 0 ? src.length : j);
}

console.log('\n[T01] wp/v2 白名单双实现');
const pyPath = block(PY, 'WP_COMMENT_PATH_RE =', 'DIAG_UPLOADS');
const ktPath = block(KT, 'private val WP_COMMENT_PATH_RE', 'REBIRTH_PREFS');

ok('P1 Kotlin 权威：总路径含 search/users/pages',
  ktPath.includes('categories|search|users|pages') && ktPath.includes('pages(/'),
  ktPath.split('\n').filter(function (l) { return l.includes('Regex("^wp/v2/'); })[0]);
ok('P2 Python 镜像：总路径含 search/users/pages',
  pyPath.includes('categories|search|users|pages') && pyPath.includes('pages(/\\d+)?'));
ok('P3 Kotlin 公开 GET 含 search/users',
  /WP_PUBLIC_GET_PATHS[\s\S]*?"wp\/v2\/search"[\s\S]*?"wp\/v2\/users"/.test(ktPath));
ok('P4 Python 公开 GET 含 search/users',
  /WP_PUBLIC_GET_PATHS[\s\S]*?"wp\/v2\/search"[\s\S]*?"wp\/v2\/users"/.test(pyPath));
ok('P5 两边都有 pages/<digits> 匿名 GET 正则',
  /WP_PUBLIC_GET_PAGE_RE/.test(ktPath) && /WP_PUBLIC_GET_PAGE_RE/.test(pyPath));
ok('P6 两边都强制 search/users 只能 GET',
  /WP_GET_ONLY_PATHS/.test(ktPath) && /WP_GET_ONLY_PATHS/.test(pyPath) &&
  /method != "GET"/.test(KT) && /wp_method != "GET"/.test(PY));
ok('P7 两边都在 /api/wp 入口执行 GET-only 校验',
  /path in WP_GET_ONLY_PATHS && method != "GET"/.test(KT) &&
  /wp_path in WP_GET_ONLY_PATHS and wp_method != "GET"/.test(PY));

console.log('\n[T01] 鬼市只读接口匿名白名单');
const pyAnon = block(PY, 'ANON_ENDPOINTS = frozenset', '})');
const ktAnon = block(KT, 'private val ANON_ENDPOINTS', ')');
const guishi = [
  'app/getInfomationIndex', 'app/getInfomationCats', 'getInfomationList', 'getInfomationSingle'
];
guishi.forEach(function (ep) {
  ok('P8 Kotlin ANON ' + ep, ktAnon.includes('"' + ep + '"'));
  ok('P9 Python ANON ' + ep, pyAnon.includes('"' + ep + '"'));
});

console.log('\n[T01] 转发逻辑零回归（只扩白名单，不改转发）');
ok('P10 Python GET 转发仍是 query + requestRemote GET',
  /request_remote\(wp_path \+ \("\?" \+ query if query else ""\), None, token, "GET"\)/.test(PY));
ok('P11 Kotlin GET 转发仍是 target + requestRemote(null)',
  /remote\.requestRemote\(target, null, token\)/.test(KT));
ok('P12 Python /api/call 仍走 request_remote b2/v1 + endpoint',
  /request_remote\("b2\/v1\/" \+ endpoint, body, token\)/.test(PY));
ok('P13 Kotlin handleWp 仍在 400 分支前校验 WP_COMMENT_PATH_RE',
  ktPath.includes('WP_COMMENT_PATH_RE') && /if \(!WP_COMMENT_PATH_RE\.matches\(path\)\)/.test(KT));
ok('P14 GET-only 校验在匿名放行之前（POST 不能借公开路径绕过）',
  KT.indexOf('path in WP_GET_ONLY_PATHS && method != "GET"') < KT.indexOf('entry == null && !publicGet') &&
  PY.indexOf('wp_path in WP_GET_ONLY_PATHS and wp_method != "GET"') < PY.indexOf('not token and not public_get'));

console.log('\n[T01] 前端 api.wp 保持 GET 语义');
const API = fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8');
ok('P15 api.wp 默认 GET 且 body 带 method/path',
  /method: String\(o\.method \|\| 'GET'\)/.test(API) &&
  /body: \{ path: String\(o\.path/.test(API));
ok('P16 api.search 用 api.wp GET 两接口',
  /path: 'wp\/v2\/search', method: 'GET'/.test(API) &&
  /path: 'wp\/v2\/users', method: 'GET'/.test(API));
ok('P17 api.search 关闭态不请求（门控）',
  /search: function \(kw, page\)[\s\S]{0,400}TG\.addon\.on\(\)/.test(API));

console.log('\n[结果] PASS=' + pass + ' FAIL=' + fail);
if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
process.exitCode = fail ? 1 : 0;
