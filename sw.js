// Maneki Neko service worker：讓 App 離線也能打開
const VERSION = 'ledger-v84';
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
    e.respondWith(fetch(req.url, { cache: 'no-cache' }).then(async res => {
      // 只存成功、沒被轉址、內容是 JavaScript 的設定檔；伺服器出錯時用上一份可用的
      if (res.ok && !res.redirected && /javascript/.test(res.headers.get('Content-Type') || '')) { const copy = res.clone(); caches.open(VERSION).then(c => c.put('./config.js', copy)); return res; }
      return (await caches.match('./config.js')) || res;
    }).catch(() => caches.match('./config.js')));
    return;
  }
  // 頁面：先拿網路上的新版，沒網路才用快取。只有首頁存成 index.html；說明頁各自存；登入回呼頁和錯誤回應都不存
  if (req.mode === 'navigate') {
    const p = url.pathname, home = p.endsWith('/') || p.endsWith('/index.html'), noCache = p.endsWith('/auth.html');
    const key = home ? './index.html' : url.origin + p;
    e.respondWith(fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
      if (res.ok && !noCache && !res.redirected) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(key, copy)); }
      return res;
    }).catch(async () => (!noCache && await caches.match(key)) || (home ? caches.match('./index.html') : new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><p style="font:16px system-ui;padding:24px">目前沒有網路，連上後再打開這一頁。<br><a href="./">回到 Maneki Neko</a></p>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))));
    return;
  }

  // 其他檔案與字型：先用快取，背景更新
  e.respondWith(caches.open(VERSION).then(async c => {
    const hit = await c.match(req);
    const net = fetch(req).then(res => { if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
