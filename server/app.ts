import cookieParser from 'cookie-parser'
import compression from 'compression'
import express, { type ErrorRequestHandler, type Request } from 'express'
import helmet from 'helmet'
import { resolve } from 'node:path'
import { Prisma, type PrismaClient } from './generated/prisma/client.js'
import { createAdminRouter } from './admin-routes.js'
import { createAppointmentRouter } from './appointment-routes.js'
import { createAuthRouter } from './auth.js'
import { getRedactedConfigInventory } from './config.js'
import { prisma } from './db.js'
import { type PaymentSchemaReport, verifyPaymentsSchemaAndForeignKeys } from './db-verify.js'
import { createPaymentRouter, createPaymentWebhookRouter, createRazorpayCheckoutRouter } from './payments.js'
import { createReceptionRouter } from './reception-routes.js'
import { getResilienceStatus } from './resilience.js'
import { createRateLimiters, requireMetaWebhookSignature } from './security.js'
import { createWebhookRouter } from './webhooks.js'

export function createApp(database: PrismaClient = prisma) {
  const app = express()
  const { apiLimiter, webhookLimiter } = createRateLimiters()
  const captureRawBody = (request: Request & { rawBody?: Buffer }, _response: unknown, buffer: Buffer) => {
    request.rawBody = buffer
  }

  app.disable('x-powered-by')
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
        frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
        connectSrc: ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
        imgSrc: ["'self'", 'data:', 'https:'],
      },
    },
  }))
  app.use(compression())
  app.use('/api/webhooks', webhookLimiter, express.json({ limit: '100kb', type: 'application/json', verify: captureRawBody }))
  app.use(express.json({ limit: '20kb', type: 'application/json' }))
  app.use(cookieParser())
  app.use('/api', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    next()
  })

  let cachedSchemaReport: PaymentSchemaReport | null = null

  app.get('/api/healthz', async (_request, response) => {
    await database.$queryRaw`SELECT 1`

    let databaseReport: Record<string, unknown> | undefined
    if (typeof (database as { $connect?: unknown }).$connect === 'function') {
      if (!cachedSchemaReport?.ok) {
        cachedSchemaReport = await verifyPaymentsSchemaAndForeignKeys(database)
      }
      databaseReport = {
        paymentsTable: cachedSchemaReport.ok ? 'verified' : 'unverified',
        foreignKeysVerified: cachedSchemaReport.foreignKeys.every((fk) => fk.verified),
        columnsVerified: cachedSchemaReport.requiredColumns.length - cachedSchemaReport.missingColumns.length,
        foreignKeys: cachedSchemaReport.foreignKeys,
        ...(cachedSchemaReport.errors.length > 0 ? { errors: cachedSchemaReport.errors } : {}),
      }
    }

    const cfg = getRedactedConfigInventory()
    response.json({
      status: 'ok',
      releaseVersion: cfg.releaseVersion,
      clinicSlug: cfg.clinicSlug,
      whatsappMode: cfg.whatsappMode,
      razorpayMode: cfg.razorpayMode,
      resilience: getResilienceStatus(),
      ...(databaseReport ? { database: databaseReport } : {}),
    })
  })

  app.use('/api/webhooks/razorpay', createPaymentWebhookRouter(database))
  app.use('/api/webhooks', requireMetaWebhookSignature, createWebhookRouter(database))
  app.use('/api/auth', createAuthRouter(database))
  app.use('/api/admin', apiLimiter, createAdminRouter(database))
  app.use('/api/reception', apiLimiter, createReceptionRouter(database))
  app.use('/api/payments', apiLimiter, createPaymentRouter(database))
  app.use('/api', apiLimiter, createRazorpayCheckoutRouter(database))
  app.use('/api', apiLimiter, createAppointmentRouter(database))
  app.use('/api', (_request, response) => {
    response.status(404).json({ error: 'API route not found.' })
  })

  const assetDirectory = resolve(process.cwd(), 'dist', 'assets')
  const frontendDirectory = resolve(process.cwd(), 'dist')

  app.use('/assets', express.static(assetDirectory, {
    dotfiles: 'allow',
    setHeaders(response, path) {
      if (/[.-][\w-]{8,}\./.test(path)) {
        response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      }
    },
  }))
  app.use(express.static(frontendDirectory, {
    index: false,
    dotfiles: 'allow',
    setHeaders(response, path) {
      if (path.endsWith('.html')) {
        response.setHeader('Cache-Control', 'no-cache')
      }
    },
  }))
  app.use((request, response, next) => {
    if (request.method !== 'GET' || request.path.startsWith('/api/')) {
      next()
      return
    }

    response.setHeader('Cache-Control', 'no-cache')
    response.sendFile('index.html', { root: frontendDirectory, dotfiles: 'allow' })
  })

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error)
      return
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        response.status(409).json({ error: 'A record with those details already exists.' })
        return
      }

      if (error.code === 'P2028' || error.code === 'P2034') {
        response.status(409).json({ error: 'Concurrent queue update timed out. Please retry.' })
        return
      }

      if (error.code === 'P2025') {
        response.status(404).json({ error: 'Record not found.' })
        return
      }

      if (error.code === 'P2003') {
        response.status(400).json({ error: 'The request references a record that does not exist.' })
        return
      }
    }

    console.error('Clinic API request failed.')
    response.status(500).json({ error: 'Internal server error.' })
  }

  app.use(errorHandler)
  return app
}
