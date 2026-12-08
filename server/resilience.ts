export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

export type CircuitBreakerOptions = {
  name: string
  failureThreshold?: number
  resetTimeoutMs?: number
}

export class CircuitOpenError extends Error {
  readonly service: string
  readonly retryAt: string

  constructor(service: string, retryAfterMs: number) {
    const retryAt = new Date(Date.now() + Math.max(0, retryAfterMs)).toISOString()
    super(`Service "${service}" is temporarily isolated by circuit breaker until ${retryAt}.`)
    this.name = 'CircuitOpenError'
    this.service = service
    this.retryAt = retryAt
  }
}

export class CircuitBreaker {
  readonly name: string
  private readonly failureThreshold: number
  private readonly resetTimeoutMs: number
  private state: CircuitBreakerState = 'CLOSED'
  private consecutiveFailures = 0
  private openedAt = 0
  private lastError: string | null = null

  constructor({ name, failureThreshold = 5, resetTimeoutMs = 30_000 }: CircuitBreakerOptions) {
    this.name = name
    this.failureThreshold = failureThreshold
    this.resetTimeoutMs = resetTimeoutMs
  }

  getSnapshot() {
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.resetTimeoutMs) {
      this.state = 'HALF_OPEN'
    }
    return {
      name: this.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      retryAt: this.state === 'OPEN' ? new Date(this.openedAt + this.resetTimeoutMs).toISOString() : null,
    }
  }

  reset() {
    this.state = 'CLOSED'
    this.consecutiveFailures = 0
    this.openedAt = 0
    this.lastError = null
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (this.state === 'OPEN') {
      const elapsed = Date.now() - this.openedAt
      if (elapsed < this.resetTimeoutMs) {
        throw new CircuitOpenError(this.name, this.resetTimeoutMs - elapsed)
      }
      this.state = 'HALF_OPEN'
    }

    try {
      const result = await operation()
      this.reset()
      return result
    } catch (error) {
      this.consecutiveFailures += 1
      this.lastError = error instanceof Error ? error.message : 'Upstream service failed'
      if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
        this.state = 'OPEN'
        this.openedAt = Date.now()
      }
      throw error
    }
  }
}

export type BackoffOptions = {
  maxRetries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  shouldRetry?: (error: unknown) => boolean
}

function defaultShouldRetry(error: unknown) {
  if (error instanceof CircuitOpenError) return false
  if (!(error instanceof Error)) return false
  const message = error.message
  if (/\bHTTP (400|401|403|404|422)\b/.test(message)) return false
  if (message.includes('131030') || message.includes('132001') || message.includes('Template name does not exist')) {
    return false
  }
  return true
}

export async function withExponentialBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  {
    maxRetries = 2,
    baseDelayMs = 150,
    maxDelayMs = 4_000,
    shouldRetry = defaultShouldRetry,
  }: BackoffOptions = {},
): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await operation(attempt)
    } catch (error) {
      if (attempt >= maxRetries || !shouldRetry(error)) {
        throw error
      }
      const jitter = 0.8 + Math.random() * 0.4
      const delayMs = Math.min(Math.round(baseDelayMs * (2 ** attempt) * jitter), maxDelayMs)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      attempt += 1
    }
  }
}

export const metaCircuitBreaker = new CircuitBreaker({
  name: 'meta-whatsapp',
  failureThreshold: 5,
  resetTimeoutMs: 30_000,
})

export const paymentCircuitBreaker = new CircuitBreaker({
  name: 'payment-gateway',
  failureThreshold: 4,
  resetTimeoutMs: 45_000,
})

export function getResilienceStatus() {
  return {
    metaWhatsApp: metaCircuitBreaker.getSnapshot(),
    paymentGateway: paymentCircuitBreaker.getSnapshot(),
  }
}
