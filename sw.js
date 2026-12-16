const APP_VERSION = 59;
const CACHE = 'kansei-v59-plan-save-r1';
const SCOPE = new URL(self.registration.scope);
const INDEX = new URL('index.html', SCOPE);
const ASSETS = [
  './',
  './index.html',
  './backup-v57.js',
  './manifest.json',
  './icon.png',
  './favicon.ico?v=47',
  './favicon-32.png?v=47',
  './apple-touch-icon.png?v=47',
].map(path => new URL(path, SCOPE).href);

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache =>
      cache.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' }))),
    ),
  );
});

self.addEventListener('activate', event => {
  // Keep the previous release's files available during the storage transition.
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== SCOPE.origin) return;

  const isAppNavigation = request.mode === 'navigate' &&
    (url.pathname === SCOPE.pathname || url.pathname === INDEX.pathname);
  const cacheKey = isAppNavigation ? INDEX.href : url.href;
  if (!ASSETS.includes(cacheKey)) return;

  event.respondWith(
    caches.open(CACHE)
      .then(cache => cache.match(cacheKey))
      .catch(() => undefined)
      .then(response => response || fetch(request)),
  );
});

function isCurrentClient(client) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => finish(false), 700);

    function finish(current) {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(current);
    }

    channel.port1.onmessage = event => finish(event.data?.version === APP_VERSION);
    channel.port1.onmessageerror = () => finish(false);

    try {
      client.postMessage({ type: 'KANSEI_CLIENT_VERSION' }, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(false);
    }
  });
}

self.addEventListener('message', event => {
  const reply = event.ports[0];
  if (event.data?.type !== 'KANSEI_CHECK_CLIENTS' || !reply) return;

  const requester = event.source;
  event.waitUntil((async () => {
    let clear = false;
    try {
      if (event.data.version === APP_VERSION && requester?.type === 'window' &&
        requester.url.startsWith(SCOPE.href)) {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const otherClients = clients.filter(client =>
          client.id !== requester.id && client.url.startsWith(SCOPE.href),
        );
        clear = (await Promise.all(otherClients.map(isCurrentClient))).every(Boolean);
      }
    } catch {
      // Without a complete client check, the page must keep storage writes gated.
    }
    try {
      reply.postMessage({ clear, version: APP_VERSION });
    } finally {
      reply.close();
    }
  })());
});
