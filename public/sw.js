const ASSET_CACHE = 'carepoint-assets-v2'
const API_CACHE = 'carepoint-api-v2'
const CACHEABLE_GET_APIS = [
  '/api/specialties',
  '/api/appointments',
  '/api/dependants',
  '/api/queue/today',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(ASSET_CACHE)
      .then((cache) => cache.addAll(['/', '/favicon.svg']).catch(() => undefined))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => ![ASSET_CACHE, API_CACHE].includes(key))
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached
        return fetch(request).then((networkResponse) => {
          if (networkResponse.ok) {
            const copy = networkResponse.clone()
            void caches.open(ASSET_CACHE).then((cache) => cache.put(request, copy))
          }
          return networkResponse
        })
      }),
    )
    return
  }

  if (CACHEABLE_GET_APIS.some((prefix) => url.pathname.startsWith(prefix))) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse.ok) {
            const copy = networkResponse.clone()
            void caches.open(API_CACHE).then((cache) => cache.put(request, copy))
          }
          return networkResponse
        })
        .catch(() => caches.match(request)),
    )
    return
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse.ok) {
            const copy = networkResponse.clone()
            void caches.open(ASSET_CACHE).then((cache) => cache.put('/', copy))
          }
          return networkResponse
        })
        .catch(() => caches.match('/')),
    )
  }
})
