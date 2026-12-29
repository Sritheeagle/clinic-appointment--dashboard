import { createApp } from './app.js'
import { validateStartupEnvironment } from './config.js'
import { prisma } from './db.js'
import { getMetaConfiguration } from './notifications/meta-whatsapp.js'
import { startNotificationWorker } from './notifications/worker.js'

const port = Number(process.env.PORT ?? 3001)
const startupInventory = validateStartupEnvironment()

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.')
}

getMetaConfiguration()
console.info(
  `Clinic config validated (${startupInventory.clinicSlug}, release=${startupInventory.releaseVersion}, payment=${startupInventory.razorpayMode}, whatsapp=${startupInventory.whatsappMode}).`,
)

const app = createApp()
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1)
}

const stopNotificationWorker = startNotificationWorker()
const server = app.listen(port, process.env.HOST ?? '127.0.0.1', () => {
  console.info(`Clinic API listening on port ${port}.`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopNotificationWorker()
    server.close(() => {
      prisma.$disconnect().then(
        () => process.exit(0),
        () => {
          console.error('Failed to disconnect from PostgreSQL.')
          process.exit(1)
        },
      )
    })
  })
}
