import { createHmac, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import rateLimit, { ipKeyGenerator, type Store } from 'express-rate-limit'

function createOptionalRedisStore(prefix: string, windowMs: number): Store | undefined {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim()
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
  if (!restUrl || !restToken) {
    return undefined
  }

  const normalizedUrl = restUrl.replace(/\/$/, '')
  return {
    async increment(key: string) {
      const redisKey = `ratelimit:${prefix}:${key}`
      const res = await fetch(`${normalizedUrl}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${restToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify([
          ['INCR', redisKey],
          ['PTTL', redisKey],
        ]),
        signal: AbortSignal.timeout(3_000),
      })
      const data = (await res.json()) as Array<{ result?: number }>
      const totalHits = Number(data?.[0]?.result ?? 1)
      let ttlMs = Number(data?.[1]?.result ?? -1)
      if (ttlMs < 0) {
        ttlMs = windowMs
        await fetch(`${normalizedUrl}/PEXPIRE/${encodeURIComponent(redisKey)}/${windowMs}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restToken}` },
          signal: AbortSignal.timeout(2_000),
        }).catch(() => undefined)
      }
      return {
        totalHits,
        resetTime: new Date(Date.now() + ttlMs),
      }
    },
    async decrement(key: string) {
      const redisKey = `ratelimit:${prefix}:${key}`
      await fetch(`${normalizedUrl}/DECR/${encodeURIComponent(redisKey)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${restToken}` },
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined)
    },
    async resetKey(key: string) {
      const redisKey = `ratelimit:${prefix}:${key}`
      await fetch(`${normalizedUrl}/DEL/${encodeURIComponent(redisKey)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${restToken}` },
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined)
    },
  }
}

export function sanitizePlainText(value: string, maxLength = 500) {
  let cleaned = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0 || (code >= 1 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      continue
    }
    cleaned += value[i]
  }
  return cleaned
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

export function verifyHmacSha256Signature(
  rawBody: Buffer | string,
  secret: string,
  providedHeader: string | undefined,
  prefix = '',
): boolean {
  if (!secret || !providedHeader) {
    return false
  }

  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex')
  const expected = Buffer.from(`${prefix}${expectedHex}`, 'utf8')
  const actual = Buffer.from(providedHeader.trim(), 'utf8')

  if (expected.length !== actual.length) {
    return false
  }

  return timingSafeEqual(expected, actual)
}

export function requireMetaWebhookSignature(
  request: Request & { rawBody?: Buffer },
  response: Response,
  next: NextFunction,
) {
  const appSecret = process.env.META_APP_SECRET?.trim()
  if (!appSecret) {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_UNSIGNED_META_WEBHOOK_TEST !== 'true') {
      response.status(503).json({ error: 'Meta webhook signing secret is not configured in production.' })
      return
    }
    next()
    return
  }

  const signature = request.get('x-hub-signature-256')
  const payloadBytes = request.rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}))
  if (!verifyHmacSha256Signature(payloadBytes, appSecret, signature, 'sha256=')) {
    response.status(401).json({ error: 'Invalid Meta webhook signature.' })
    return
  }

  next()
}

export function createRateLimiters() {
  const isTestEnv = process.env.NODE_ENV === 'test' || process.env.DISABLE_RATE_LIMIT === 'true'
  const skipInTest = () => isTestEnv

  const keyByUserOrIp = (request: Request) => (
    request.authUser?.id
      ? `user:${request.authUser.id}`
      : ipKeyGenerator(request.ip || '127.0.0.1')
  )

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: keyByUserOrIp,
    store: createOptionalRedisStore('api', 60 * 1000),
    message: { error: 'Too many requests. Please wait a moment before retrying.' },
  })

  const paymentLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: skipInTest,
    keyGenerator: keyByUserOrIp,
    store: createOptionalRedisStore('pay', 10 * 60 * 1000),
    message: { error: 'Too many payment requests. Please wait a few minutes before retrying.' },
  })

  const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: skipInTest,
    store: createOptionalRedisStore('hook', 60 * 1000),
    message: { error: 'Webhook rate limit exceeded.' },
  })

  return {
    apiLimiter,
    paymentLimiter,
    webhookLimiter,
  }
}
