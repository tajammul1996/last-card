/* Last Card service worker.
   - Opening the app asks the server for the latest page first. If that takes longer than
     NAV_TIMEOUT_MS (bad network) or fails (offline), the saved copy opens instead, and the
     fresh one is saved for next time. If an old copy still opens, the app updates itself.
   - Scripts with a version in their address (?v=…) never change, so they come from the cache.
   - Offline, the saved app still opens and practice works.
   - Your-turn alerts arrive while the app is closed. */
const CACHE = 'lc-v4';
const NAV_TIMEOUT_MS = 3000;
const SHELL = ['/', '/socket.io/socket.io.min.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// keep one copy per script: a new version replaces the old one
async function putVersioned(c, req, res) {
  const path = new URL(req.url).pathname;
  for (const k of await c.keys()) if (new URL(k.url).pathname === path && k.url !== req.url) c.delete(k);
  return c.put(req, res);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    // fonts: cache first, they never change
    e.respondWith(caches.open(CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req).then((r) => { c.put(req, r.clone()); return r; }))));
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/socket.io/') && url.search) return; // live connection, never cached

  // the app page (home, and personal /t/ links): saved copy now, fresh copy for next time
  if (req.mode === 'navigate' && (url.pathname === '/' || /^\/t\/[^/]+\/?$/.test(url.pathname))) {
    e.respondWith(caches.open(CACHE).then(async (c) => {
      const net = fetch(url.pathname === '/' ? '/' + url.search : '/', { cache: 'no-store', credentials: 'same-origin' })
        .then((r) => { if (r.ok) c.put('/', r.clone()); return r; });
      const hit = await c.match('/');
      if (!hit) return net.catch(() => new Response('Offline', { status: 503 }));
      // fresh page first; the saved copy only when the network is slow or gone
      const fresh = await Promise.race([net.then((r) => (r.ok ? r : null), () => null), new Promise((res) => setTimeout(() => res(null), NAV_TIMEOUT_MS))]);
      if (fresh) return fresh;
      e.waitUntil(net.catch(() => {}));
      return hit;
    }));
    return;
  }

  // versioned scripts and the connection library: cache first
  if (url.searchParams.has('v') || url.pathname === '/socket.io/socket.io.min.js') {
    e.respondWith(caches.open(CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req).then((r) => { if (r.ok) putVersioned(c, req, r.clone()); return r; }))));
    return;
  }

  // everything else: network first, cache as the offline fallback
  e.respondWith(fetch(req).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return r;
  }).catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('/') : Response.error()))));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: 'Last Card', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Last Card', {
    body: d.body || '', tag: d.tag || 'lc', renotify: true, icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', data: { url: d.url || '/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  // ?src=push lets the app count opens that came from an alert
  const raw = (e.notification.data && e.notification.data.url) || '/';
  const url = raw.replace(/^([^#?]*)/, (p) => p + '?src=push');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
