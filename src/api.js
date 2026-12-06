const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
let onUnauthorizedHandler = null

export function setUnauthorizedHandler(handler) {
  onUnauthorizedHandler = handler
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export async function api(path, options = {}) {
  const headers = new Headers(options.headers)
  headers.set('Accept', 'application/json')

  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json')
  }

  const targetUrl = path.startsWith('/') ? `${apiBaseUrl}${path}` : path
  const response = await fetch(targetUrl, {
    ...options,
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

  return payload
}
