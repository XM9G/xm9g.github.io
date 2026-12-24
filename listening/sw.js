// Keeps the page itself working offline. Play data lives in IndexedDB (see app.js)
// and artwork is left to the browser's own cache.
const CACHE = 'listening-v21';
const SHELL = ['./', 'style.css', 'advanced.js', 'app.js', 'lengths.json', 'covers.json', 'albums.json', 'manifest.webmanifest', 'icons/icon.svg'];
const FONTS = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

self.addEventListener('install', e => {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
    e.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k.startsWith('listening-') && k !== CACHE).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

async function networkFirst(req, key) {
    const cache = await caches.open(CACHE);
    try {
        const res = await fetch(req);
        if (res.ok) cache.put(key, res.clone());
        return res;
    } catch (err) {
        const hit = await cache.match(key);
        if (hit) return hit;
        throw err;
    }
}

async function cacheFirst(req) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
    return res;
}

self.addEventListener('fetch', e => {
    if (e.request.method !== 'GET') return;
    const url = new URL(e.request.url);
    if (url.origin === location.origin) {
        e.respondWith(networkFirst(e.request, e.request.mode === 'navigate' ? './' : e.request));
    } else if (FONTS.includes(url.origin)) {
        e.respondWith(cacheFirst(e.request));
    }
});
