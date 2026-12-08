import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'
import { verifyPaymentsSchemaAndForeignKeys } from './db-verify.js'

function printReport({
  status,
  stage,
  details = [],
  errors = [],
}: {
  status: 'SUCCESS' | 'FAILED'
  stage: string
  details?: string[]
  errors?: string[]
}) {
  console.log('\n=== DEPLOYMENT & MIGRATION STATUS REPORT ===')
  console.log(`Status: ${status}`)
  console.log(`Stage: ${stage}`)
  console.log(`Timestamp: ${new Date().toISOString()}`)
  for (const line of details) {
    console.log(`- ${line}`)
  }
  if (errors.length > 0) {
    console.error('Error Logs:')
    for (const err of errors) {
      console.error(`  * ${err}`)
    }
  }
  console.log('============================================\n')
}

const databaseUrl = process.env.DATABASE_URL

if (!databaseUrl) {
  printReport({ status: 'FAILED', stage: 'configuration', errors: ['DATABASE_URL is required.'] })
  throw new Error('DATABASE_URL is required.')
}

const parsedUrl = new URL(databaseUrl)

if (process.env.DATABASE_HOST) {
  parsedUrl.hostname = process.env.DATABASE_HOST
}

if (parsedUrl.hostname.endsWith('.render.com') && !parsedUrl.searchParams.has('sslmode')) {
  parsedUrl.searchParams.set('sslmode', 'require')
}

process.env.DATABASE_URL = parsedUrl.toString()

const prismaCli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url))
const migration = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
  env: process.env,
  encoding: 'utf8',
})

if (migration.stdout) process.stdout.write(migration.stdout)
if (migration.stderr) process.stderr.write(migration.stderr)

if (migration.error || migration.status !== 0) {
  const errors = [
    ...(migration.error ? [migration.error.message] : []),
    ...(migration.stderr ? [migration.stderr.trim()] : []),
    `prisma migrate deploy exited with status ${migration.status ?? 1}`,
  ]
  printReport({ status: 'FAILED', stage: 'prisma migrate deploy', errors })
  process.exit(migration.status ?? 1)
}

const requiresSsl = parsedUrl.hostname.endsWith('.render.com')
  || parsedUrl.searchParams.get('sslmode') === 'require'
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
  ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
})
const prismaClient = new PrismaClient({ adapter })

try {
  const schemaReport = await verifyPaymentsSchemaAndForeignKeys(prismaClient)
  if (!schemaReport.ok) {
    printReport({
      status: 'FAILED',
      stage: 'payments schema & foreign-key verification',
      details: [`Table checked: ${schemaReport.table}`],
      errors: schemaReport.errors,
    })
    process.exit(1)
  }

  printReport({
    status: 'SUCCESS',
    stage: 'prisma migrate deploy & schema verification',
    details: [
      `Migrations applied cleanly`,
      `Verified columns on ${schemaReport.table}: ${schemaReport.requiredColumns.join(', ')}`,
      ...schemaReport.foreignKeys.map(
        (fk) => `FK verified: ${schemaReport.table}.${fk.column} -> ${fk.referencesTable}.${fk.referencesColumn} (${fk.constraintName})`,
      ),
    ],
  })
} finally {
  await prismaClient.$disconnect()
}

if (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 12) {
  const seedScript = fileURLToPath(new URL('./seed-admin.js', import.meta.url))
  const seed = spawnSync(process.execPath, [seedScript], {
    env: process.env,
    stdio: 'inherit',
  })

  if (seed.error) {
    throw seed.error
  }

  if (seed.status !== 0) {
    process.exit(seed.status ?? 1)
  }
}

await import('./index.js')
