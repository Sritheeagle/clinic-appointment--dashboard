import bcrypt from 'bcryptjs'
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Router, type NextFunction, type Request, type Response } from 'express'
import rateLimit from 'express-rate-limit'
import jwt from 'jsonwebtoken'
import { UserRole, type PrismaClient } from './generated/prisma/client.js'
import { z } from 'zod'
import { recordAuditLog, recordConsentEvent } from './audit.js'
import { DEFAULT_CLINIC_ID } from './config.js'

const cookieName = 'clinic_session'
const bcryptSaltRounds = 10
const sessionLifetimeMs = 8 * 60 * 60 * 1000
const dummyPasswordHash = bcrypt.hash(randomBytes(32).toString('hex'), bcryptSaltRounds)
const roleSchema = z.nativeEnum(UserRole)
const phoneSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().regex(
    /^\+[1-9]\d{7,14}$/,
    'Phone must use international format with a country code (for example, +919876543210).',
  ).optional(),
)
const registerSchema = z.object({
  email: z.string().email().max(254).transform((value) => value.trim().toLowerCase()),
  password: z.string()
    .min(12, 'Password must be at least 12 characters.')
    .max(128, 'Password must be 128 characters or fewer.'),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  phone: phoneSchema,
  whatsappConsent: z.boolean().default(false),
})
const loginSchema = z.object({
  email: z.string().trim().min(1).max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(128),
  mfaCode: z.string().trim().regex(/^\d{6}$/).optional(),
})
const loginEmailSchema = z.string().email()
const forgotPasswordSchema = z.object({
  identifier: z.string().trim().min(1, 'Enter your email or username.').max(254).transform((value) => value.toLowerCase()),
  note: z.string().trim().max(500).optional(),
})

export type AuthUser = {
  id: string
  role: UserRole
  clinicId: string
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser
    }
  }
}

function getJwtSecret() {
  const secret = process.env.JWT_SECRET

  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error('JWT_SECRET must contain at least 32 bytes.')
  }

  return secret
}

function getMfaKeyBuffer() {
  const raw = process.env.MFA_ENCRYPTION_KEY?.trim() || getJwtSecret()
  return createHmac('sha256', 'clinic-mfa-key').update(raw).digest()
}

const base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function encodeBase32(bytes: Buffer): string {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += base32Alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    output += base32Alphabet[(value << (5 - bits)) & 31]
  }
  return output
}

function decodeBase32(secret: string): Buffer {
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of clean) {
    const idx = base32Alphabet.indexOf(ch)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function generateTotpCode(secretBase32: string, stepOffset = 0, nowMs = Date.now()): string {
  const key = decodeBase32(secretBase32)
  const counter = Math.floor(nowMs / 30_000) + stepOffset
  const counterBuf = Buffer.alloc(8)
  counterBuf.writeBigInt64BE(BigInt(counter), 0)
  const hmac = createHmac('sha1', key).update(counterBuf).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const bin = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff)
  return String(bin % 1_000_000).padStart(6, '0')
}

export function verifyTotpCode(secretBase32: string, code: string, nowMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(code.trim())) return false
  for (const offset of [-1, 0, 1]) {
    const expected = generateTotpCode(secretBase32, offset, nowMs)
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code.trim()))) {
      return true
    }
  }
  return false
}

function encryptMfaSecret(secretBase32: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', getMfaKeyBuffer(), iv)
  const encrypted = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
}

function decryptMfaSecret(stored: string): string | null {
  const [ivHex, tagHex, dataHex] = stored.split(':')
  if (!ivHex || !tagHex || !dataHex) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', getMfaKeyBuffer(), Buffer.from(ivHex, 'hex'))
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

function sessionCookieSecure() {
  return process.env.COOKIE_SECURE === 'true'
    || (process.env.COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production')
}

export function setSessionCookie(response: Response, user: { id: string; role: UserRole; clinicId?: string | null }) {
  const token = jwt.sign(
    { role: user.role, clinicId: user.clinicId || DEFAULT_CLINIC_ID },
    getJwtSecret(),
    {
      subject: user.id,
      expiresIn: '8h',
      issuer: 'clinic-api',
      audience: 'clinic-web',
    },
  )

  response.cookie(cookieName, token, {
    httpOnly: true,
    secure: sessionCookieSecure(),
    sameSite: 'strict',
    path: '/',
    maxAge: sessionLifetimeMs,
  })
}

export function clearSessionCookie(response: Response) {
  response.clearCookie(cookieName, {
    httpOnly: true,
    secure: sessionCookieSecure(),
    sameSite: 'strict',
    path: '/',
  })
}

function verifySessionToken(token: unknown): AuthUser | null {
  if (typeof token !== 'string') {
    return null
  }

  try {
    const verified = jwt.verify(token, getJwtSecret(), {
      issuer: 'clinic-api',
      audience: 'clinic-web',
    })

    if (typeof verified === 'string' || typeof verified.sub !== 'string') {
      return null
    }

    const role = roleSchema.safeParse(verified.role)
    if (!role.success) {
      return null
    }

    const clinicId = typeof verified.clinicId === 'string' && verified.clinicId.length > 0
      ? verified.clinicId
      : DEFAULT_CLINIC_ID

    return { id: verified.sub, role: role.data, clinicId }
  } catch {
    return null
  }
}

export function getOptionalAuthUser(request: Request): AuthUser | null {
  return verifySessionToken(request.cookies?.[cookieName])
}

export function authenticate(request: Request, response: Response, next: NextFunction) {
  const token = request.cookies?.[cookieName]

  if (typeof token !== 'string') {
    response.status(401).json({ error: 'Authentication required.' })
    return
  }

  const authUser = verifySessionToken(token)
  if (!authUser) {
    response.status(401).json({ error: 'Invalid or expired session.' })
    return
  }

  request.authUser = authUser
  next()
}

export function authorize(...roles: UserRole[]) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (!request.authUser) {
      response.status(401).json({ error: 'Authentication required.' })
      return
    }

    if (!roles.includes(request.authUser.role)) {
      response.status(403).json({ error: 'You do not have permission to perform this action.' })
      return
    }

    next()
  }
}

export function createAuthRouter(prisma: PrismaClient) {
  const router = Router()
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  })
  const registrationLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
  })
  const forgotPasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  })

  router.post('/register', registrationLimiter, async (request, response) => {
    const body = registerSchema.safeParse(request.body)

    if (!body.success) {
      response.status(400).json({
        error: body.error.issues.map(({ message }) => message).join(' '),
        details: body.error.flatten(),
      })
      return
    }

    if (body.data.whatsappConsent && !body.data.phone) {
      response.status(400).json({ error: 'A phone number is required to consent to WhatsApp notifications.' })
      return
    }

    const clinicId = process.env.DEFAULT_CLINIC_ID?.trim() || DEFAULT_CLINIC_ID
    const passwordHash = await bcrypt.hash(body.data.password, bcryptSaltRounds)
    const user = await prisma.user.create({
      data: {
        clinicId,
        email: body.data.email,
        passwordHash,
        firstName: body.data.firstName,
        lastName: body.data.lastName,
        phone: body.data.phone,
        whatsappConsent: body.data.whatsappConsent,
        role: UserRole.PATIENT,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        whatsappConsent: true,
      },
    })

    if (typeof (prisma as { patientProfile?: { create?: (args: unknown) => Promise<unknown> } }).patientProfile?.create === 'function') {
      await prisma.patientProfile.create({
        data: {
          clinicId,
          accountUserId: user.id,
          fullName: `${user.firstName} ${user.lastName}`.trim(),
          contactPhone: body.data.phone ?? null,
          isAdult: true,
        },
      }).catch(() => undefined)
    }

    if (body.data.whatsappConsent) {
      await recordConsentEvent(prisma, {
        clinicId,
        userId: user.id,
        channel: 'WHATSAPP',
        granted: true,
        purpose: 'OP booking confirmation and live queue notifications',
        recordedByUserId: user.id,
      })
    }

    setSessionCookie(response, { ...user, clinicId })
    response.status(201).json({ user })
  })

  router.post('/login', loginLimiter, async (request, response) => {
    const body = loginSchema.safeParse(request.body)

    if (!body.success) {
      response.status(400).json({ error: 'Invalid email/username or password.' })
      return
    }

    const email = loginEmailSchema.safeParse(body.data.email)
    const loginSelect = {
      id: true,
      clinicId: true,
      email: true,
      passwordHash: true,
      firstName: true,
      lastName: true,
      role: true,
      whatsappConsent: true,
      mfaEnabled: true,
      mfaSecretEnc: true,
      isActive: true,
    } as const
    const user = email.success
      ? await prisma.user.findUnique({ where: { email: email.data }, select: loginSelect })
      : await prisma.user.findUnique({ where: { username: body.data.email }, select: loginSelect })
    const storedHash = user?.passwordHash ?? await dummyPasswordHash
    const passwordMatches = await bcrypt.compare(body.data.password, storedHash)

    if (!user || !user.isActive || !passwordMatches) {
      response.status(401).json({ error: 'Invalid email/username or password.' })
      return
    }

    if (user.mfaEnabled && user.mfaSecretEnc) {
      const mfaSecret = decryptMfaSecret(user.mfaSecretEnc)
      if (!body.data.mfaCode) {
        response.status(401).json({
          error: 'MFA verification code is required for this account.',
          mfaRequired: true,
        })
        return
      }
      if (!mfaSecret || !verifyTotpCode(mfaSecret, body.data.mfaCode)) {
        response.status(401).json({ error: 'Invalid MFA verification code.', mfaRequired: true })
        return
      }
    }

    if (typeof prisma.user?.update === 'function') {
      const now = new Date()
      if (bcrypt.getRounds(user.passwordHash) > bcryptSaltRounds) {
        void bcrypt.hash(body.data.password, bcryptSaltRounds)
          .then((passwordHash) => prisma.user.update({
            where: { id: user.id },
            data: { passwordHash, lastLoginAt: now },
          }))
          .catch(() => undefined)
      } else {
        void prisma.user.update({
          where: { id: user.id },
          data: { lastLoginAt: now },
        }).catch(() => undefined)
      }
    }

    await recordAuditLog(prisma, {
      clinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
      actorUserId: user.id,
      actorRole: user.role,
      action: 'AUTH_LOGIN',
      resourceType: 'User',
      resourceId: user.id,
      summary: `${user.role} signed in`,
    })

    setSessionCookie(response, user)
    response.json({
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        whatsappConsent: user.whatsappConsent,
        ...(user.mfaEnabled ? { mfaEnabled: true } : {}),
      },
    })
  })

  router.post('/mfa/setup', authenticate, authorize(UserRole.ADMIN, UserRole.DOCTOR, UserRole.STAFF), async (request, response) => {
    const authUser = requireAuthUser(request)
    const secret = encodeBase32(randomBytes(20))
    const encrypted = encryptMfaSecret(secret)
    await prisma.user.update({
      where: { id: authUser.id },
      data: { mfaSecretEnc: encrypted, mfaEnabled: false },
    })
    const account = await prisma.user.findUnique({ where: { id: authUser.id }, select: { email: true } })
    const label = encodeURIComponent(`CarepointClinic:${account?.email || authUser.id}`)
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=CarepointClinic`
    response.json({ secret, otpauthUrl, mfaEnabled: false })
  })

  router.post('/mfa/verify', authenticate, authorize(UserRole.ADMIN, UserRole.DOCTOR, UserRole.STAFF), async (request, response) => {
    const authUser = requireAuthUser(request)
    const parsed = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).safeParse(request.body)
    if (!parsed.success) {
      response.status(400).json({ error: 'Enter a valid 6-digit authenticator code.' })
      return
    }
    const user = await prisma.user.findUnique({
      where: { id: authUser.id },
      select: { id: true, clinicId: true, mfaSecretEnc: true },
    })
    const secret = user?.mfaSecretEnc ? decryptMfaSecret(user.mfaSecretEnc) : null
    if (!secret || !verifyTotpCode(secret, parsed.data.code)) {
      response.status(400).json({ error: 'Verification code did not match.' })
      return
    }
    await prisma.user.update({
      where: { id: authUser.id },
      data: { mfaEnabled: true },
    })
    await recordAuditLog(prisma, {
      clinicId: user?.clinicId ?? authUser.clinicId,
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'MFA_ENABLED',
      resourceType: 'User',
      resourceId: authUser.id,
      summary: 'Staff/practitioner enabled TOTP MFA.',
    })
    response.json({ mfaEnabled: true })
  })

  router.post('/mfa/disable', authenticate, authorize(UserRole.ADMIN, UserRole.DOCTOR, UserRole.STAFF), async (request, response) => {
    const authUser = requireAuthUser(request)
    await prisma.user.update({
      where: { id: authUser.id },
      data: { mfaEnabled: false, mfaSecretEnc: null },
    })
    await recordAuditLog(prisma, {
      clinicId: authUser.clinicId,
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'MFA_DISABLED',
      resourceType: 'User',
      resourceId: authUser.id,
      summary: 'Staff/practitioner disabled TOTP MFA.',
    })
    response.json({ mfaEnabled: false })
  })

  router.post('/forgot-password', forgotPasswordLimiter, async (request, response) => {
    const body = forgotPasswordSchema.safeParse(request.body)

    if (!body.success) {
      response.status(400).json({ error: 'Enter your registered doctor email or username.' })
      return
    }

    const email = loginEmailSchema.safeParse(body.data.identifier)
    const user = await prisma.user.findUnique({
      where: email.success ? { email: email.data } : { username: body.data.identifier },
      select: { id: true, role: true, isActive: true },
    })

    if (
      user
      && user.isActive
      && (user.role === UserRole.DOCTOR || user.role === UserRole.STAFF)
      && typeof prisma.passwordResetRequest?.create === 'function'
    ) {
      await prisma.passwordResetRequest.create({
        data: {
          userId: user.id,
          requestedIdentifier: body.data.identifier,
          note: body.data.note || null,
          status: 'OPEN',
        },
      })
    }

    response.status(200).json({
      ok: true,
      message: 'If a matching practitioner account exists, your password recovery request has been sent to the clinic administrator.',
    })
  })

  router.post('/logout', (_request, response) => {
    clearSessionCookie(response)
    response.status(204).end()
  })

  router.patch('/whatsapp-consent', authenticate, async (request, response) => {
    const body = z.object({ consent: z.boolean() }).safeParse(request.body)

    if (!body.success) {
      response.status(400).json({ error: 'consent must be a boolean.' })
      return
    }

    if (body.data.consent) {
      const currentUser = await prisma.user.findUnique({
        where: { id: request.authUser!.id },
        select: { phone: true },
      })

      if (!currentUser?.phone) {
        response.status(400).json({ error: 'A phone number is required to consent to WhatsApp notifications.' })
        return
      }
    }

    const user = await prisma.user.update({
      where: { id: request.authUser!.id },
      data: {
        whatsappConsent: body.data.consent,
        ...(body.data.consent ? { consentWithdrawnAt: null } : { consentWithdrawnAt: new Date() }),
      },
      select: { id: true, whatsappConsent: true, clinicId: true },
    })

    await recordConsentEvent(prisma, {
      clinicId: user.clinicId ?? request.authUser!.clinicId,
      userId: user.id,
      channel: 'WHATSAPP',
      granted: body.data.consent,
      purpose: body.data.consent ? 'Patient opted in for queue alerts' : 'Patient withdrew WhatsApp consent',
      recordedByUserId: request.authUser!.id,
    })

    response.json({ user })
  })

  router.post('/consent/withdraw', authenticate, async (request, response) => {
    const authUser = requireAuthUser(request)
    const now = new Date()
    const user = await prisma.user.update({
      where: { id: authUser.id },
      data: { whatsappConsent: false, consentWithdrawnAt: now },
      select: { id: true, whatsappConsent: true, consentWithdrawnAt: true },
    })
    await recordConsentEvent(prisma, {
      clinicId: authUser.clinicId,
      userId: authUser.id,
      channel: 'ALL_MESSAGING',
      granted: false,
      purpose: 'Explicit consent withdrawal',
      recordedByUserId: authUser.id,
    })
    response.json({ user, withdrawnAt: now.toISOString() })
  })

  router.get('/export-data', authenticate, async (request, response) => {
    const authUser = requireAuthUser(request)
    const profile = await prisma.user.findUnique({
      where: { id: authUser.id },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        role: true,
        whatsappConsent: true,
        consentWithdrawnAt: true,
        createdAt: true,
      },
    })
    const appointments = typeof prisma.appointment?.findMany === 'function'
      ? await prisma.appointment.findMany({
        where: { patientId: authUser.id },
        select: {
          id: true,
          appointmentDate: true,
          startTime: true,
          status: true,
          source: true,
          tokenNumber: true,
          consultationFeePaise: true,
          paymentStatus: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      })
      : []
    await recordAuditLog(prisma, {
      clinicId: authUser.clinicId,
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'PATIENT_DATA_EXPORT',
      resourceType: 'User',
      resourceId: authUser.id,
      summary: 'User exported personal booking summary.',
    })
    response.json({
      exportedAt: new Date().toISOString(),
      profile,
      appointments,
    })
  })

  router.get('/session', async (request, response) => {
    const authUser = verifySessionToken(request.cookies?.[cookieName])
    if (!authUser) {
      response.json({ user: null })
      return
    }

    const user = await prisma.user.findUnique({
      where: { id: authUser.id },
      select: {
        id: true,
        clinicId: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        whatsappConsent: true,
        mfaEnabled: true,
      },
    })

    if (!user) {
      clearSessionCookie(response)
      response.json({ user: null })
      return
    }

    response.json({ user })
  })

  router.get('/me', authenticate, async (request, response) => {
    const user = await prisma.user.findUnique({
      where: { id: request.authUser!.id },
      select: {
        id: true,
        clinicId: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        whatsappConsent: true,
        mfaEnabled: true,
      },
    })

    if (!user) {
      clearSessionCookie(response)
      response.status(401).json({ error: 'Session user no longer exists.' })
      return
    }

    response.json({ user })
  })

  return router
}

export function requireAuthUser(request: Request) {
  if (!request.authUser) {
    throw new Error('Authenticated request is missing its user context.')
  }

  return request.authUser
}
