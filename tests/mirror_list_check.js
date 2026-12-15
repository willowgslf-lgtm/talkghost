#!/usr/bin/env node
/**
 * 镜像列表静态断言：DEFAULT_MIRRORS 必须只含 2026-12-15 实测可用线路，
 * 且 rotate()/rewrite() 逻辑未被改动。运行：node tests/mirror_list_check.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(
  path.join(ROOT, 'android/app/src/main/java/com/talkghost/reader/proxy/RemoteFetcher.kt'),
  'utf8',
);

const EXPECTED = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://xsadwsd.kdns.fr/',
  'https://fastgit.cc/',
];
// 失效 + 实测偏慢/连不上的线路都不得参与轮换（后台按 hashCode 轮换，慢线路也会被轮到）。
const DEAD = ['ghfast.top', 'ghproxy.net', 'ghproxy.imciel.com',
  'github.ednovas.xyz', 'tvv.tw'];

const block = src.slice(
  src.indexOf('val DEFAULT_MIRRORS: List<String> = listOf('),
  src.indexOf('private val cursor'),
);
const found = Array.from(block.matchAll(/"(https:\/\/[^"]+)"/g)).map((m) => m[1]);

const checks = [];
function check(name, fn) {
  try { fn(); checks.push('PASS  ' + name); console.log('PASS  ' + name); }
  catch (err) { checks.push('FAIL  ' + name + ' :: ' + err.message); console.error('FAIL  ' + name + ' :: ' + err.message); process.exitCode = 1; }
}

check('六条可用线路按稳定性排序', function () {
  assert.deepStrictEqual(found, EXPECTED);
});
check('含官方主站与新域名', function () {
  assert(found.includes('https://gh-proxy.com/'));
  assert(found.includes('https://gh-proxy.org/'));
});
check('不含已失效域名', function () {
  for (const dead of DEAD) assert(!found.some((u) => u.includes(dead)), '列表仍含 ' + dead);
});
check('rotate() 逻辑未改', function () {
  assert(src.includes('fun rotate(): Int = cursor.getAndIncrement() and Int.MAX_VALUE'));
});
check('rewrite() 逻辑未改', function () {
  assert(src.includes('fun rewrite(url: String, mirror: String): String'));
  assert(src.includes('return "$prefix/$url"'));
});
check('版本.json 无镜像字段（缺省走 Kotlin 列表）', function () {
  for (const f of ['update/version.json', 'web/update/version.json',
    'android/app/src/main/assets/public/update/version.json',
    'ios/App/App/public/update/version.json']) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert(!/"mirrors"\s*:/.test(text), f + ' 出现了 mirrors 字段，需同步');
  }
});

console.log('\n实际列表：' + JSON.stringify(found, null, 2));
console.log('IS_PASS: ' + (process.exitCode ? 'NO' : 'YES') +
  '（' + checks.filter((r) => r.startsWith('PASS')).length + '/' + checks.length + '）');
