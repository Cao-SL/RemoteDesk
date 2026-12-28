/// <reference lib="webworker" />
// Network-first shell: installable and quick to reopen, but never pins users to outdated security code.
const sw = self as unknown as ServiceWorkerGlobalScope;
const NAME = 'suidesk-shell';
sw.addEventListener('install', () => void sw.skipWaiting());
sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));
sw.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname === '/healthz') return;
  e.respondWith((async () => {
    const c = await caches.open(NAME);
    try {
      const r = await fetch(e.request);
      if (r.ok) await c.put(e.request, r.clone());
      return r;
    } catch { return (await c.match(e.request)) ?? Response.error(); }
  })());
});
