import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'

const globalForPrisma = globalThis as typeof globalThis & { clinicPrisma?: PrismaClient }

function configuredDatabaseUrl() {
  const databaseUrl = process.env.DATABASE_URL

  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required.')
  }

  const parsedUrl = new URL(databaseUrl)

  if (process.env.DATABASE_HOST) {
    parsedUrl.hostname = process.env.DATABASE_HOST
  }

  return parsedUrl.toString()
}

export const prisma = globalForPrisma.clinicPrisma ?? new PrismaClient({
  adapter: new PrismaPg({
    connectionString: configuredDatabaseUrl(),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5000,
  }),
})

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.clinicPrisma = prisma
}
