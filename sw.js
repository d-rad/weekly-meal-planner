// ── Service worker ───────────────────────────────────────────────────────────
// Only handles push notifications. It deliberately does no caching, so a new
// deploy is picked up on the next load just like before.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json().data || {}; } catch (e) { /* show the fallback below */ }
  // Always show something: iOS revokes push access after silent pushes.
  event.waitUntil(self.registration.showNotification(data.title || '📅 Calendar', {
    body: data.body || '',
    tag: data.tag || undefined,
    renotify: !!data.tag,
    icon: 'icons/icon-192.png',
    data: { date: data.date || '' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const date = (event.notification.data && event.notification.data.date) || '';
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open) {
      open.postMessage({ type: 'open-calendar', date });
      return open.focus();
    }
    return self.clients.openWindow(`./?tab=calendar&date=${encodeURIComponent(date)}`);
  })());
});
