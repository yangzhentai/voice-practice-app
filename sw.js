const shellCache = 'vpa-shell-v27';
const shellFiles = [
  './index.html', './styles.css', './app.js', './storage.js', './audio.js',
  './lame.min.js',
  './manifest.json', './icons/icon-192.png', './icons/icon-512.png',
];
const shellURLs = new Set(shellFiles.map(file => new URL(file, self.registration.scope).href));

self.addEventListener('install', event => {
  const requests = shellFiles.map(file => new Request(new URL(file, self.registration.scope), { cache: 'reload' }));
  event.waitUntil(caches.open(shellCache).then(cache => cache.addAll(requests)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const oldCaches = (await caches.keys()).filter(name =>
      name === 'vpa-v1' || (name.startsWith('vpa-shell-') && name !== shellCache));
    await Promise.all(oldCaches.map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function serveShell(request, key) {
  const cache = await caches.open(shellCache);
  let failure;
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (!response.ok) {
      if (response.status < 500) return response;
      failure = response;
    } else {
      try { await cache.put(key, response.clone()); } catch (error) { console.warn(error); }
      return response;
    }
  } catch (error) {
    console.warn(error);
  }
  return await cache.match(key) || failure || new Response('暂时无法打开录音练习室', { status: 503 });
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const appPage = new URL('index.html', self.registration.scope);
  if (request.mode === 'navigate' && url.origin === appPage.origin) {
    const root = new URL(self.registration.scope);
    if (url.pathname === root.pathname || url.pathname === appPage.pathname) {
      event.respondWith(serveShell(request, appPage.href));
    }
  } else if (shellURLs.has(url.href)) {
    event.respondWith(serveShell(request, url.href));
  }
});
