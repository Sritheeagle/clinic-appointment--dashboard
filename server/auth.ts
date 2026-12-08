import bcrypt from 'bcryptjs'
import { randomBytes } from 'node:crypto'
import { Router, type NextFunction, type Request, type Response } from 'express'
import rateLimit from 'express-rate-limit'
import jwt from 'jsonwebtoken'
import { UserRole, type PrismaClient } from './generated/prisma/client.js'
import { z } from 'zod'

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
})
const loginEmailSchema = z.string().email()
const forgotPasswordSchema = z.object({
  identifier: z.string().trim().min(1, 'Enter your email or username.').max(254).transform((value) => value.toLowerCase()),
  note: z.string().trim().max(500).optional(),
})

export type AuthUser = {
  id: string
  role: UserRole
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

function sessionCookieSecure() {
  return process.env.COOKIE_SECURE === 'true'
    || (process.env.COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production')
}

export function setSessionCookie(response: Response, user: AuthUser) {
  const token = jwt.sign(
    { role: user.role },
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

    return { id: verified.sub, role: role.data }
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

    const passwordHash = await bcrypt.hash(body.data.password, bcryptSaltRounds)
    const user = await prisma.user.create({
      data: {
        email: body.data.email,
        passwordHash,
        firstName: body.data.firstName,
        lastName: body.data.lastName,
        phone: body.data.phone,
        whatsappConsent: body.data.whatsappConsent,
        role: UserRole.PATIENT,
      },
      select: { id: true, email: true, firstName: true, lastName: true, role: true, whatsappConsent: true },
    })

    setSessionCookie(response, user)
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
      email: true,
      passwordHash: true,
      firstName: true,
      lastName: true,
      role: true,
      whatsappConsent: true,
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

    setSessionCookie(response, user)
    response.json({
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        whatsappConsent: user.whatsappConsent,
      },
    })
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
      data: { whatsappConsent: body.data.consent },
      select: { id: true, whatsappConsent: true },
    })

    response.json({ user })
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
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        whatsappConsent: true,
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
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        whatsappConsent: true,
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
