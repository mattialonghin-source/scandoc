const CACHE = 'scandoc-v6';
const ASSETS = [
  './', 'index.html', 'manifest.json', 'css/style.css',
  'js/icons.js', 'js/pdf.js', 'js/vision.js', 'js/camera.js', 'js/editor.js', 'js/app.js',
  'lib/opencv.js', 'fonts/Barlow-400.woff2', 'fonts/Barlow-500.woff2', 'fonts/Barlow-700.woff2', 'fonts/BarlowCondensed-600.woff2', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable.png'
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  // codice app: rete prima (aggiornamenti), poi cache; opencv: cache prima
  const big = url.pathname.endsWith('/lib/opencv.js');
  if (big) {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
  } else {
    e.respondWith(fetch(e.request).then(r => {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })));
  }
});
