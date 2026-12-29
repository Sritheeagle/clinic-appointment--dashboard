import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'

const globalForPrisma = globalThis as typeof globalThis & { clinicPrisma?: PrismaClient }

function configuredDatabase() {
  const databaseUrl = process.env.DATABASE_URL

  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required.')
  }

  const parsedUrl = new URL(databaseUrl)

  if (process.env.DATABASE_HOST) {
    parsedUrl.hostname = process.env.DATABASE_HOST
  }

  const requiresSsl = parsedUrl.hostname.endsWith('.render.com')
    || parsedUrl.searchParams.get('sslmode') === 'require'

  return {
    connectionString: parsedUrl.toString(),
    ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
  }
}

const databaseConfig = configuredDatabase()

export const prisma = globalForPrisma.clinicPrisma ?? new PrismaClient({
  transactionOptions: {
    maxWait: 10_000,
    timeout: 15_000,
  },
  adapter: new PrismaPg({
    connectionString: databaseConfig.connectionString,
    ssl: databaseConfig.ssl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  }),
})

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.clinicPrisma = prisma
}
