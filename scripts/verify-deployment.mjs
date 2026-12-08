import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../server/generated/prisma/client.js'
import { verifyPaymentsSchemaAndForeignKeys } from '../server/db-verify.js'

const deployUrl = (process.env.DEPLOY_URL || 'https://clinic-appointment-dashboard-sable.vercel.app').replace(/\/$/, '')
const checkDb = process.env.VERIFY_DB === 'true' || Boolean(process.env.DATABASE_URL?.trim())
const checkRemote = process.env.VERIFY_REMOTE !== 'false'

const checks = []
const errors = []

async function runDbVerification() {
  const databaseUrl = process.env.DATABASE_URL?.trim()
  if (!databaseUrl) {
    checks.push('Database verification skipped (DATABASE_URL not set locally)')
    return
  }

  const parsedUrl = new URL(databaseUrl)
  if (parsedUrl.hostname.endsWith('.render.com') && !parsedUrl.searchParams.has('sslmode')) {
    parsedUrl.searchParams.set('sslmode', 'require')
  }

  if (process.env.RUN_MIGRATE_DEPLOY === 'true') {
    const prismaCli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url))
    const mig = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: parsedUrl.toString() },
      encoding: 'utf8',
    })
    if (mig.stdout) process.stdout.write(mig.stdout)
    if (mig.stderr) process.stderr.write(mig.stderr)
    if (mig.error || mig.status !== 0) {
      errors.push(
        `Migration failed: ${mig.error?.message || mig.stderr?.trim() || `exit code ${mig.status}`}`,
      )
      return
    }
    checks.push('Prisma migrations deployed cleanly')
  }

  const requiresSsl = parsedUrl.hostname.endsWith('.render.com')
    || parsedUrl.searchParams.get('sslmode') === 'require'
  const adapter = new PrismaPg({
    connectionString: parsedUrl.toString(),
    ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
  })
  const prisma = new PrismaClient({ adapter })
  try {
    const report = await verifyPaymentsSchemaAndForeignKeys(prisma)
    if (!report.ok) {
      errors.push(...report.errors)
    } else {
      checks.push(`Database table '${report.table}' verified columns: ${report.requiredColumns.join(', ')}`)
      for (const fk of report.foreignKeys) {
        checks.push(`FK verified: ${report.table}.${fk.column} -> ${fk.referencesTable}.${fk.referencesColumn} (${fk.constraintName})`)
      }
    }
  } catch (error) {
    errors.push(`Database verification failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await prisma.$disconnect().catch(() => undefined)
  }
}

async function runRemoteVerification() {
  try {
    const healthRes = await fetch(`${deployUrl}/api/healthz`, { signal: AbortSignal.timeout(15_000) })
    const healthText = await healthRes.text()
    let healthJson = null
    try {
      healthJson = JSON.parse(healthText)
    } catch {
      errors.push(`Live /api/healthz returned non-JSON HTTP ${healthRes.status}: ${healthText.slice(0, 200)}`)
      return
    }

    if (healthRes.status !== 200 || healthJson?.status !== 'ok') {
      errors.push(`Live /api/healthz failed: HTTP ${healthRes.status} body=${healthText}`)
      return
    }
    checks.push(`Live /api/healthz: HTTP 200 (${deployUrl})`)

    if (healthJson.database) {
      if (healthJson.database.paymentsTable !== 'verified' || !healthJson.database.foreignKeysVerified) {
        errors.push(`Live DB payment schema check unverified: ${JSON.stringify(healthJson.database)}`)
      } else {
        checks.push(`Live DB paymentsTable='verified', foreignKeysVerified=true, columnsVerified=${healthJson.database.columnsVerified}`)
        for (const fk of healthJson.database.foreignKeys ?? []) {
          checks.push(`Live FK verified: clinic_payments.${fk.column} -> ${fk.referencesTable}.${fk.referencesColumn} (${fk.constraintName})`)
        }
      }
    }

    const pageRes = await fetch(`${deployUrl}/`, { signal: AbortSignal.timeout(15_000) })
    if (pageRes.status !== 200) {
      errors.push(`Live frontend / returned HTTP ${pageRes.status}`)
    } else {
      checks.push(`Live frontend /: HTTP 200`)
    }

    const payInitProbe = await fetch(`${deployUrl}/api/payments/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    })
    if (payInitProbe.status !== 401) {
      errors.push(`Expected HTTP 401 on unauthenticated POST /api/payments/initiate, got ${payInitProbe.status}`)
    } else {
      checks.push('Live auth guard POST /api/payments/initiate: HTTP 401')
    }

    const webhookProbe = await fetch(`${deployUrl}/api/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"event":"payment_link.paid"}',
      signal: AbortSignal.timeout(15_000),
    })
    const webhookBody = await webhookProbe.text()
    if (![401, 503].includes(webhookProbe.status)) {
      errors.push(`Live webhook guard failed-open! HTTP ${webhookProbe.status} body=${webhookBody}`)
    } else {
      checks.push(`Live webhook signature guard POST /api/webhooks/razorpay: HTTP ${webhookProbe.status} (${webhookBody.trim()})`)
    }
  } catch (error) {
    errors.push(`Remote verification request failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

if (checkDb) {
  await runDbVerification()
}
if (checkRemote) {
  await runRemoteVerification()
}

console.log('\n================ PAYMENT & DEPLOYMENT VERIFICATION REPORT ================')
console.log(`STATUS: ${errors.length === 0 ? 'SUCCESS' : 'FAILED'}`)
console.log(`TIMESTAMP: ${new Date().toISOString()}`)
if (checks.length > 0) {
  console.log('VERIFIED CHECKS:')
  for (const item of checks) {
    console.log(`  [PASS] ${item}`)
  }
}
if (errors.length > 0) {
  console.error('ERROR LOGS:')
  for (const err of errors) {
    console.error(`  [FAIL] ${err}`)
  }
}
console.log('==========================================================================\n')

if (errors.length > 0) {
  process.exit(1)
}
