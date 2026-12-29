const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
let onUnauthorizedHandler = null
const responseCache = new Map()
const inFlightGets = new Map()
const maxCacheEntries = 100
const offlineQueueStorageKey = 'carepoint_offline_queue_v1'
const lastSyncStorageKey = 'carepoint_last_sync_at'
const queueListeners = new Set()
const syncListeners = new Set()
let lastSyncAt = (typeof window !== 'undefined' && window.localStorage?.getItem(lastSyncStorageKey)) || ''

function recordLastSyncAt() {
  lastSyncAt = new Date().toISOString()
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(lastSyncStorageKey, lastSyncAt)
    } catch {
      // Ignore storage limits
    }
  }
  for (const listener of syncListeners) {
    listener(lastSyncAt)
  }
}

export function getLastSyncAt() {
  return lastSyncAt
}

export function subscribeLastSyncAt(listener) {
  syncListeners.add(listener)
  listener(lastSyncAt)
  return () => syncListeners.delete(listener)
}

function readOfflineQueue() {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(offlineQueueStorageKey)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeOfflineQueue(queue) {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(offlineQueueStorageKey, JSON.stringify(queue))
  } catch {
    // Ignore storage quota errors
  }
  for (const listener of queueListeners) {
    listener(queue.length)
  }
}

export function getOfflineQueueCount() {
  return readOfflineQueue().length
}

export function subscribeOfflineQueue(listener) {
  queueListeners.add(listener)
  listener(getOfflineQueueCount())
  return () => queueListeners.delete(listener)
}

function enqueueOfflineAction(action) {
  const queue = readOfflineQueue()
  const nextItem = {
    id: action.id || `offline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    path: action.path,
    method: action.method,
    body: action.body ?? null,
    label: action.label || 'Queued clinic action',
    queuedAt: new Date().toISOString(),
  }
  writeOfflineQueue([...queue, nextItem])
  return nextItem
}

export async function flushOfflineQueue() {
  const queue = readOfflineQueue()
  if (queue.length === 0 || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return { synced: 0, remaining: queue.length }
  }

  const remaining = []
  let synced = 0

  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i]
    try {
      const targetUrl = item.path.startsWith('/') ? `${apiBaseUrl}${item.path}` : item.path
      const res = await fetch(targetUrl, {
        method: item.method,
        headers: {
          Accept: 'application/json',
          ...(item.body !== null ? { 'Content-Type': 'application/json' } : {}),
        },
        credentials: apiBaseUrl ? 'include' : 'same-origin',
        body: item.body ?? undefined,
      })

      if (res.status >= 500) {
        remaining.push(...queue.slice(i))
        break
      }

      // 2xx or deterministic 4xx (validation/conflict) completes queue item cleanly
      synced += 1
    } catch {
      remaining.push(...queue.slice(i))
      break
    }
  }

  writeOfflineQueue(remaining)
  if (synced > 0) {
    responseCache.clear()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('carepoint:synced', { detail: { synced, remaining: remaining.length } }))
    }
  }
  return { synced, remaining: remaining.length }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    void flushOfflineQueue()
  })
}

export function setUnauthorizedHandler(handler) {
  onUnauthorizedHandler = handler
}

export function getCachedApi(path, maxAgeMs = 15_000) {
  const entry = responseCache.get(path)
  if (!entry) return null
  if (Date.now() - entry.cachedAt > maxAgeMs) return null
  return entry.data
}

export function invalidateApiCache(prefixes = []) {
  if (!prefixes.length) {
    responseCache.clear()
    return
  }

  for (const key of responseCache.keys()) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      responseCache.delete(key)
    }
  }
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export async function api(path, options = {}) {
  const {
    cacheTtlMs = 0,
    force = false,
    queueIfOffline = false,
    offlineLabel = '',
    ...fetchOptions
  } = options
  const method = (fetchOptions.method || 'GET').toUpperCase()
  const isGet = method === 'GET'

  if (isGet && !force && cacheTtlMs > 0) {
    const cached = getCachedApi(path, cacheTtlMs)
    if (cached !== null) {
      return cached
    }
  }

  if (isGet && !force && !fetchOptions.signal && inFlightGets.has(path)) {
    return inFlightGets.get(path)
  }

  if (!isGet && queueIfOffline && typeof navigator !== 'undefined' && navigator.onLine === false) {
    const queued = enqueueOfflineAction({
      path,
      method,
      body: fetchOptions.body,
      label: offlineLabel,
    })
    return { queuedOffline: true, offlineActionId: queued.id, offlineLabel: queued.label }
  }

  const executeRequest = async () => {
    const headers = new Headers(fetchOptions.headers)
    headers.set('Accept', 'application/json')

    if (fetchOptions.body !== undefined) {
      headers.set('Content-Type', 'application/json')
    }

    const targetUrl = path.startsWith('/') ? `${apiBaseUrl}${path}` : path
    let response
    try {
      response = await fetch(targetUrl, {
        ...fetchOptions,
        method,
        headers,
        credentials: apiBaseUrl ? 'include' : 'same-origin',
      })
    } catch (networkError) {
      if (!isGet && queueIfOffline) {
        const queued = enqueueOfflineAction({
          path,
          method,
          body: fetchOptions.body,
          label: offlineLabel,
        })
        return { queuedOffline: true, offlineActionId: queued.id, offlineLabel: queued.label }
      }
      throw networkError
    }

    const payload = response.status === 204 ? null : await response.json()
    recordLastSyncAt()

    if (!response.ok) {
      if (
        response.status === 401
        && onUnauthorizedHandler
        && !path.startsWith('/api/auth/login')
        && !path.startsWith('/api/auth/register')
        && !path.startsWith('/api/auth/me')
        && !path.startsWith('/api/payments/public/')
      ) {
        onUnauthorizedHandler()
      }
      throw new ApiError(payload?.error ?? `Request failed with status ${response.status}.`, response.status)
    }

    if (isGet) {
      if (responseCache.size >= maxCacheEntries) {
        const oldestKey = responseCache.keys().next().value
        if (oldestKey) responseCache.delete(oldestKey)
      }
      responseCache.set(path, { data: payload, cachedAt: Date.now() })
    } else {
      responseCache.clear()
    }

    return payload
  }

  if (isGet && !fetchOptions.signal) {
    const promise = executeRequest().finally(() => {
      inFlightGets.delete(path)
    })
    inFlightGets.set(path, promise)
    return promise
  }

  return executeRequest()
}
