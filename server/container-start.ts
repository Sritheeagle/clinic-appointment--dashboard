import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const databaseUrl = process.env.DATABASE_URL

if (!databaseUrl) {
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
  stdio: 'inherit',
})

if (migration.error) {
  throw migration.error
}

if (migration.status !== 0) {
  process.exit(migration.status ?? 1)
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
