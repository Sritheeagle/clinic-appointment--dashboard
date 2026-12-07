import cookieParser from 'cookie-parser'
import compression from 'compression'
import express, { type ErrorRequestHandler } from 'express'
import helmet from 'helmet'
import { resolve } from 'node:path'
import { Prisma, type PrismaClient } from './generated/prisma/client.js'
import { createAdminRouter } from './admin-routes.js'
import { createAppointmentRouter } from './appointment-routes.js'
import { createAuthRouter } from './auth.js'
import { prisma } from './db.js'
import { createWebhookRouter } from './webhooks.js'

export function createApp(database: PrismaClient = prisma) {
  const app = express()

  app.disable('x-powered-by')
  app.use(helmet())
  app.use(compression())
  app.use(express.json({ limit: '20kb', type: 'application/json' }))
  app.use(cookieParser())
  app.use('/api', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    next()
  })

  app.get('/api/healthz', async (_request, response) => {
    await database.$queryRaw`SELECT 1`
    response.json({ status: 'ok' })
  })

  app.use('/api/webhooks', express.json({ limit: '100kb', type: 'application/json' }), createWebhookRouter(database))
  app.use('/api/auth', createAuthRouter(database))
  app.use('/api/admin', createAdminRouter(database))
  app.use('/api', createAppointmentRouter(database))
  app.use('/api', (_request, response) => {
    response.status(404).json({ error: 'API route not found.' })
  })

  const assetDirectory = resolve(process.cwd(), 'dist', 'assets')
  const frontendDirectory = resolve(process.cwd(), 'dist')

  app.use('/assets', express.static(assetDirectory, {
    setHeaders(response, path) {
      if (/[.-][\w-]{8,}\./.test(path)) {
        response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      }
    },
  }))
  app.use(express.static(frontendDirectory, {
    index: false,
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
    response.sendFile(resolve(frontendDirectory, 'index.html'))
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
