import bcrypt from 'bcryptjs'
import { UserRole } from './generated/prisma/client.js'
import { z } from 'zod'
import { prisma } from './db.js'

const adminUsernameSchema = z.string()
  .trim()
  .min(3)
  .max(50)
  .regex(/^[a-zA-Z0-9._@-]+$/)
  .transform((value) => value.toLowerCase())
const setupSchema = z.object({
  ADMIN_PASSWORD: z.string().min(12).max(128),
  ADMIN_FIRST_NAME: z.string().trim().min(1).max(80).optional(),
  ADMIN_LAST_NAME: z.string().trim().min(1).max(80).optional(),
})
const adminEmail = 'admin@clinic.com'
const adminUsername = 'admin@svt'

async function seedInitialAdmin() {
  const parsedUsername = adminUsernameSchema.safeParse(process.env.ADMIN_USERNAME ?? adminUsername)

  if (!parsedUsername.success) {
    throw new Error('Set a valid ADMIN_USERNAME before creating the administrator.')
  }

  const existingUser = await prisma.user.findUnique({
    where: { email: adminEmail },
    select: { id: true, role: true, username: true },
  })

  if (existingUser) {
    if (existingUser.role !== UserRole.ADMIN) {
      throw new Error(`${adminEmail} already exists but is not an administrator; no changes were made.`)
    }

    if (existingUser.username === parsedUsername.data) {
      console.info('Admin account already exists; no changes made.')
      return
    }

    if (existingUser.username) {
      throw new Error(`${adminEmail} already has a different username; no changes were made.`)
    }

    await prisma.user.update({
      where: { id: existingUser.id },
      data: { username: parsedUsername.data },
    })
    console.info('Admin username configured; password unchanged.')
    return
  }

  const parsedSetup = setupSchema.safeParse(process.env)

  if (!parsedSetup.success) {
    throw new Error('Set a strong ADMIN_PASSWORD (at least 12 characters) before creating the administrator.')
  }

  const passwordHash = await bcrypt.hash(parsedSetup.data.ADMIN_PASSWORD, 12)
  const user = await prisma.user.upsert({
    where: { email: adminEmail },
    update: { username: parsedUsername.data },
    create: {
      email: adminEmail,
      username: parsedUsername.data,
      passwordHash,
      firstName: parsedSetup.data.ADMIN_FIRST_NAME ?? 'Clinic',
      lastName: parsedSetup.data.ADMIN_LAST_NAME ?? 'Administrator',
      role: UserRole.ADMIN,
    },
    select: { role: true },
  })

  if (user.role !== UserRole.ADMIN) {
    throw new Error(`${adminEmail} already exists but is not an administrator; no changes were made.`)
  }

  console.info('Initial clinic administrator created.')
}

seedInitialAdmin()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Initial administrator setup failed.')
    process.exitCode = 1
  })
  .finally(async () => prisma.$disconnect())
