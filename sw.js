// Maneki Neko service worker：讓 App 離線也能打開
const VERSION = 'ledger-v56';
const SHELL = ['./', './index.html', './config.js', './manifest.webmanifest', './icons/favicon-64.png', './icons/icon-192.png', './icons/icon-dark-192.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return; // 資料 API 一律走網路
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const fonts = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
  if (!sameOrigin && !fonts) return;
  if (url.searchParams.has('b')) return; // 版本檢查：直接走網路，不放快取

  // 設定檔：先拿網路上的新版
  if (sameOrigin && url.pathname.endsWith('/config.js')) {
    e.respondWith(fetch(req.url, { cache: 'no-cache' }).then(res => { const copy = res.clone(); caches.open(VERSION).then(c => c.put('./config.js', copy)); return res; }).catch(() => caches.match('./config.js')));
    return;
  }
  // 頁面：先拿網路上的新版，沒網路才用快取
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
      const copy = res.clone();
      caches.open(VERSION).then(c => c.put('./index.html', copy));
      return res;
    }).catch(() => caches.match('./index.html')));
    return;
  }

  // 其他檔案與字型：先用快取，背景更新
  e.respondWith(caches.open(VERSION).then(async c => {
    const hit = await c.match(req);
    const net = fetch(req).then(res => { if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
