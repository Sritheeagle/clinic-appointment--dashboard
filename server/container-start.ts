import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const databaseUrl = process.env.DATABASE_URL

if (!databaseUrl) {
  throw new Error('DATABASE_URL is required.')
}

if (process.env.DATABASE_HOST) {
  const parsedUrl = new URL(databaseUrl)
  parsedUrl.hostname = process.env.DATABASE_HOST
  process.env.DATABASE_URL = parsedUrl.toString()
}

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

await import('./index.js')
