/* 言の葉 KOTONOHA — offline-first service worker.
   静态资源 cache-first；页面导航 network-first 回退缓存。
   词库/课文/语法/设置等可变 API 永不缓存，防止上传后仍读到旧列表。 */
const CACHE = 'kotonoha-v51'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('kotonoha-v') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

function put(request, response) {
  if (!response || !response.ok) return
  const copy = response.clone()
  caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {})
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)

  if (url.pathname.startsWith('/api/')) return

  // 跨域（如 Google Fonts）：cache-first，后台填充。
  if (url.origin !== self.location.origin) {
    event.respondWith(
      caches.match(request).then((hit) => {
        const network = fetch(request).then((response) => { put(request, response); return response })
        return hit || network.catch(() => hit)
      }),
    )
    return
  }

  // 页面导航：network-first，离线回退到缓存的 index.html（SPA）。
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => { put('/index.html', response); return response })
        .catch(() => caches.match('/index.html')),
    )
    return
  }

  // 同源静态资源（hash 过的 JS/CSS/图标）：cache-first。
  event.respondWith(
    caches.match(request).then((hit) => {
      if (hit) return hit
      return fetch(request).then((response) => { put(request, response); return response })
    }),
  )
})
