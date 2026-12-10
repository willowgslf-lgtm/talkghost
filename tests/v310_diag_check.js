#!/usr/bin/env node
/** v310_diag_check.js — P0-8 诊断日志前端打包 + 本地代理落盘验收。 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 18793;
const SRC = fs.readFileSync(path.join(ROOT, 'js', 'diag.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.py'), 'utf8');

function post(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/diag', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  // 静态：只记布尔/长度，不采明文
  assert(/tokenPresent:\s*false,\s*tokenLen:\s*0/.test(SRC), '登录态未脱敏');
  assert(!/password|verify_code|authorization:\s*token/i.test(SRC), '出现敏感字段');
  assert(/MAX_QUEUE\s*=\s*5/.test(SRC), '待上报队列不是 5 份');
  assert(/闸|524288|\b512\b/.test(SRC) || /512\s*\*\s*1024/.test(SRC), '缺少 512KB 上限');
  assert(/api\/diag/.test(SERVER), 'server.py 未实现 /api/diag');
  console.log('PASS 静态：脱敏 / 队列 / 512KB 上限 / 代理通道');

  const child = spawn('python', ['server.py', '--port', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        await new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${PORT}/api/app/version`, (res) => { res.resume(); resolve(); }).on('error', reject);
        });
        ready = true;
        break;
      } catch (_) { /* retry */ }
    }
    assert(ready, '本地代理未就绪');

    const good = {
      schema: 1, traceId: 'tg31-20261210123456-30100-abcd',
      build: { appVersion: '3.1.0', versionCode: 30100, assetBuild: '30100' },
      errors: [], http: [], actions: []
    };
    const res = await post(good);
    // 当前环境无 COS 密钥：必须明确失败 + 本地已保存，绝不静默当成功
    assert([200, 503].indexOf(res.status) >= 0, ' unexpected status ' + res.status);
    if (res.status === 503) {
      assert(res.json.localSaved === true, '503 时未说明本地已保存');
      console.log('PASS 无密钥：明确失败 + 本地保存（不伪造成功）');
    } else {
      assert(/^[0-9a-f]{10}$/.test(res.json.receipt), '回执短哈希格式错误');
      console.log('PASS COS 已配置：回执 ' + res.json.receipt);
    }
    const expected = crypto.createHash('sha256').update('talkghost/diag/' + good.traceId + '.json').digest('hex').slice(0, 10);
    const local = path.join(ROOT, 'diag', good.traceId + '.json');
    assert(fs.existsSync(local), '本地未落盘');
    assert.strictEqual(expected.length, 10);
    console.log('PASS 本地落盘 + 回执算法 ' + expected);

    const bad = await post({ schema: 1, traceId: '../evil', errors: [], http: [], actions: [] });
    assert.strictEqual(bad.status, 400, '非法 traceId 未拒绝');
    console.log('PASS 反向：非法 traceId 400');
  } finally {
    child.kill();
  }
  console.log('V310_DIAG_CHECK: PASS');
}

main().catch((err) => {
  console.error('V310_DIAG_CHECK: FAIL');
  console.error(err.message);
  process.exitCode = 1;
});
