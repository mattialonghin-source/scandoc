/* ScanDoc — funzionamento offline.
   Tutta l'app viene salvata sul telefono alla prima apertura. Dopo:
   - file grandi che non cambiano (motore OpenCV, font, icone): sempre dalla copia sul telefono;
   - codice dell'app: si apre subito dalla copia sul telefono e intanto cerca aggiornamenti in
     sottofondo. Funziona quindi senza rete, con rete lenta e anche se il sito risponde con un
     errore (es. sito disattivato o repository reso privato): le risposte di errore non vengono
     mai salvate e non sostituiscono la copia buona. */
const CACHE = 'scandoc-v7';
const ASSETS = [
  './', 'index.html', 'manifest.json', 'css/style.css',
  'js/icons.js', 'js/pdf.js', 'js/vision.js', 'js/camera.js', 'js/editor.js', 'js/app.js',
  'lib/opencv.js', 'fonts/Barlow-400.woff2', 'fonts/Barlow-500.woff2', 'fonts/Barlow-700.woff2', 'fonts/BarlowCondensed-600.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable.png'
];
const STATIC = /\/(lib\/opencv\.js|fonts\/[^/]+\.woff2|icons\/[^/]+\.png)$/;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('scandoc-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function fromCache(req) {
  const c = await caches.open(CACHE);
  let r = await c.match(req, { ignoreSearch: true });
  // la pagina principale può essere richiesta come "./" o "index.html"
  if (!r && req.mode === 'navigate') r = (await c.match('index.html')) || (await c.match('./'));
  return r;
}

// Apertura immediata dalla copia sul telefono; intanto controlla in sottofondo se c'è una versione
// nuova (verrà usata alla prossima apertura). Senza copia (primo avvio) scarica dalla rete.
async function cacheThenRefresh(e) {
  const req = e.request;
  const refresh = fetch(req).then(res => {
    if (res && res.ok) { const copy = res.clone(); return caches.open(CACHE).then(c => c.put(req, copy)).then(() => res); }
    return res; // errori (404, 500…) non vengono mai salvati
  });
  const cached = await fromCache(req);
  if (cached) { e.waitUntil(refresh.catch(() => {})); return cached; }
  return refresh;
}

async function cacheFirst(req) {
  const c = await fromCache(req);
  if (c) return c;
  const res = await fetch(req);
  if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(x => x.put(req, copy)).catch(() => {}); }
  return res;
}

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  e.respondWith(STATIC.test(url.pathname) ? cacheFirst(e.request) : cacheThenRefresh(e));
});
