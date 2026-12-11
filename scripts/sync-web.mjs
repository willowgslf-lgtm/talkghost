// 构建前同步：把项目根目录的 Web 层静态文件拷贝到 web/（Capacitor webDir）。
// 仅做拷贝同步，不改动源文件。根目录 index.html/app.js/styles.css/sw.js 由工程师维护，
// 每次构建前重跑本脚本即可获得最新内容。
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');

const FILES = ['index.html', 'app.js', 'styles.css', 'sw.js', 'manifest.webmanifest'];
// assets/ 放无封面文章的本地 CC0 兜底底图，必须随 webDir 一起进包。
const DIRS = ['js', 'data', 'icons', 'assets'];

rmSync(WEB, { recursive: true, force: true });
mkdirSync(WEB, { recursive: true });

for (const f of FILES) {
  cpSync(path.join(ROOT, f), path.join(WEB, f));
}
for (const d of DIRS) {
  cpSync(path.join(ROOT, d), path.join(WEB, d), { recursive: true });
}

// 版本真源：只带 version.json（原生 /api/app/version 读 assets/public/update/version.json）。
// 安装包本身不复制进 web/，否则 APK 里会再塞一份 APK，包体直接翻倍。
mkdirSync(path.join(WEB, 'update'), { recursive: true });
cpSync(path.join(ROOT, 'update', 'version.json'), path.join(WEB, 'update', 'version.json'));

console.log('[sync-web] web/ 已同步: ' + [...FILES, ...DIRS, 'update/version.json'].join(', '));
