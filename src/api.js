const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
let onUnauthorizedHandler = null
const responseCache = new Map()
const inFlightGets = new Map()
const maxCacheEntries = 100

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
  const { cacheTtlMs = 0, force = false, ...fetchOptions } = options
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

  const executeRequest = async () => {
    const headers = new Headers(fetchOptions.headers)
    headers.set('Accept', 'application/json')

    if (fetchOptions.body !== undefined) {
      headers.set('Content-Type', 'application/json')
    }

    const targetUrl = path.startsWith('/') ? `${apiBaseUrl}${path}` : path
    const response = await fetch(targetUrl, {
      ...fetchOptions,
      method,
      headers,
      credentials: apiBaseUrl ? 'include' : 'same-origin',
    })
    const payload = response.status === 204 ? null : await response.json()

    if (!response.ok) {
      if (
        response.status === 401
        && onUnauthorizedHandler
        && !path.startsWith('/api/auth/login')
        && !path.startsWith('/api/auth/register')
        && !path.startsWith('/api/auth/me')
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
