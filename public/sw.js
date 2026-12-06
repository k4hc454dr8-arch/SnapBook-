// SnapBook : service worker (installation, hors ligne + notifications)
// Change VERSION à chaque mise à jour importante pour que les téléphones récupèrent la nouvelle version.
const VERSION = 'snapbook-v2';
const SHELL = ['/', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/vendor/supabase-2.120.0.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).catch(() => { }).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  // On ne garde jamais : les autres sites (Supabase, Twitch…), les appels /api et les pubs vidéo.
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || /\.(mp4|mov|webm)$/i.test(url.pathname)) return;
  const save = r => { if (r.ok) { const copy = r.clone(); caches.open(VERSION).then(c => c.put(req.mode === 'navigate' ? '/' : req, copy)); } return r; };
  // La page et la configuration : internet d'abord (toujours la dernière version), la copie gardée si pas de réseau.
  if (req.mode === 'navigate' || url.pathname === '/config.js') {
    e.respondWith(fetch(req).then(save).catch(() => caches.match(req.mode === 'navigate' ? '/' : req)));
    return;
  }
  // Icônes, bibliothèque… : la copie gardée d'abord.
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(save)));
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'SnapBook', {
    body: d.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || '/' }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  })());
});
