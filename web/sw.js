/* TalkGhost 离线缓存 v17
 * 变化点：
 *   1. 缓存桶版本 v17（3.3.7 我的发布全类型收录 + slug 用户文章修复：强制失效 v16 缓存桶，确保 overlays.js 等新资源生效）
 *   2. ASSETS 新增 js/calendar.js（3.3.5 日历签到模块）
 *   3. activate 时保留 tg-tts-* 音频桶（播放器三层缓存的第二层）
 *   4. 静态资源网络优先，保证代码更新立即生效；离线回退缓存
 */
const CACHE = 'talkghost-reader-v17';
const TTS_PREFIX = 'tg-tts-';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './js/core.js',
  './js/api.js',
  './js/data.js',
  './js/ui.js',
  './js/views.js',
  './js/calendar.js',
  './js/profile.js',
  './js/overlays.js',
  './js/reader.js',
  './js/player.js',
  './js/social.js',
  './js/circle.js',
  './js/splash.js',
  './js/update.js',
  './js/post.js',
  './js/festival.js',
  './data/articles.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE && !key.startsWith(TTS_PREFIX))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  // js/update.js 的「重启生效」会发这个信号
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  const isData =
    url.pathname.endsWith('/data/articles.js') || url.pathname.endsWith('/data/articles.json');

  if (isData) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
