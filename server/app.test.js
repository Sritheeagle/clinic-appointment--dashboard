import assert from 'node:assert/strict'
import bcrypt from 'bcryptjs'
import { get } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createApp } from './app.ts'

process.env.JWT_SECRET ??= 'test-only-secret-with-more-than-thirty-two-bytes'

async function withApp(prisma, run) {
  const server = createApp(prisma).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()

  try {
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}

test('patient registration returns a secure HttpOnly session cookie', async () => {
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'patient@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  const prisma = {
    user: {
      create: async () => user,
      findUnique: async () => user,
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'a-strong-password-123',
        firstName: user.firstName,
        lastName: user.lastName,
      }),
    })
    const cookie = registration.headers.get('set-cookie')

    assert.equal(registration.status, 201)
    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /SameSite=Strict/i)
    assert.deepEqual((await registration.json()).user, user)

    const session = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie.split(';')[0] },
    })

    assert.equal(session.status, 200)
    assert.deepEqual((await session.json()).user, user)
  })
})

test('registration explains password and international phone requirements', async () => {
  const prisma = { user: { create: async () => assert.fail('Invalid registration must not create a user.') } }

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'patient@example.test',
        password: 'short',
        firstName: 'Asha',
        lastName: 'Rao',
        phone: '1234567890',
        whatsappConsent: true,
      }),
    })
    const payload = await response.json()

    assert.equal(response.status, 400)
    assert.match(payload.error, /at least 12 characters/i)
    assert.match(payload.error, /international format/i)
  })
})

test('registration accepts an empty optional phone string', async () => {
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'nophone@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  const prisma = {
    user: {
      create: async ({ data }) => {
        assert.equal(data.phone, undefined)
        return user
      },
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'a-strong-password-123',
        firstName: user.firstName,
        lastName: user.lastName,
        phone: '',
        whatsappConsent: false,
      }),
    })

    assert.equal(response.status, 201)
    assert.deepEqual((await response.json()).user, user)
  })
})

test('administrator can log in with a case-insensitive username', async () => {
  const password = 'a-strong-admin-password-2026'
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'admin@clinic.com',
    username: 'admin@svt',
    passwordHash: await bcrypt.hash(password, 4),
    firstName: 'Clinic',
    lastName: 'Administrator',
    role: 'ADMIN',
    whatsappConsent: false,
    isActive: true,
  }
  const prisma = {
    user: {
      findUnique: async ({ where }) => where.username === 'admin@svt' ? user : null,
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'Admin@svt', password }),
    })

    assert.equal(response.status, 200)
    assert.match(response.headers.get('set-cookie'), /HttpOnly/i)
    assert.deepEqual((await response.json()).user, {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      whatsappConsent: user.whatsappConsent,
    })
  })
})

test('logout clears the session cookie using the same secure setting as login', async () => {
  const previousNodeEnv = process.env.NODE_ENV
  const previousCookieSecure = process.env.COOKIE_SECURE
  process.env.NODE_ENV = 'production'
  process.env.COOKIE_SECURE = 'false'
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'patient@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  const prisma = {
    user: {
      create: async () => user,
      findUnique: async () => user,
    },
  }

  try {
    await withApp(prisma, async (baseUrl) => {
      const registration = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: user.email,
          password: 'a-strong-password-123',
          firstName: user.firstName,
          lastName: user.lastName,
        }),
      })
      const cookie = registration.headers.get('set-cookie').split(';')[0]
      const logout = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie },
      })
      const clearedCookie = logout.headers.get('set-cookie')

      assert.equal(logout.status, 204)
      assert.doesNotMatch(clearedCookie, /;\s*Secure(?:;|$)/i)
      assert.match(clearedCookie, /Expires=/i)
    })
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
    if (previousCookieSecure === undefined) delete process.env.COOKIE_SECURE
    else process.env.COOKIE_SECURE = previousCookieSecure
  }
})

test('appointment routes reject requests without a session', async () => {
  await withApp({}, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/appointments`)

    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'Authentication required.' })
  })
})

test('compresses large API responses and prevents API data from being cached', async () => {
  const specialties = Array.from({ length: 100 }, (_, index) => ({
    id: `specialty-${index}`,
    name: `Specialty ${index}`,
    description: 'A department description long enough to make this response compressible.',
  }))
  const prisma = { specialty: { findMany: async () => specialties } }

  await withApp(prisma, async (baseUrl) => {
    const response = await new Promise((resolve, reject) => {
      get(`${baseUrl}/api/specialties`, { headers: { 'Accept-Encoding': 'gzip' } }, (result) => {
        const chunks = []
        result.on('data', (chunk) => chunks.push(chunk))
        result.on('end', () => resolve({
          status: result.statusCode,
          headers: result.headers,
          body: Buffer.concat(chunks),
        }))
        result.on('error', reject)
      }).on('error', reject)
    })

    assert.equal(response.status, 200)
    assert.equal(response.headers['content-encoding'], 'gzip')
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(JSON.parse(gunzipSync(response.body).toString()).specialties.length, 100)
  })
})

test('WhatsApp consent cannot be enabled without a phone number', async () => {
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'patient@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  const prisma = {
    user: {
      create: async () => user,
      findUnique: async () => ({ phone: null }),
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'a-strong-password-123',
        firstName: user.firstName,
        lastName: user.lastName,
      }),
    })
    const cookie = registration.headers.get('set-cookie').split(';')[0]
    const response = await fetch(`${baseUrl}/api/auth/whatsapp-consent`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consent: true }),
    })

    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /phone number is required/i)
  })
})

test('registration hashes passwords with bcrypt cost factor 10', async () => {
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'fast-hash@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  let capturedHash = ''
  const prisma = {
    user: {
      create: async ({ data }) => {
        capturedHash = data.passwordHash
        return user
      },
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'a-strong-password-123',
        firstName: user.firstName,
        lastName: user.lastName,
      }),
    })

    assert.equal(response.status, 201)
    assert.equal(bcrypt.getRounds(capturedHash), 10)
  })
})

test('patient appointments endpoint selects only required dashboard fields', async () => {
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'patient-select@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  let capturedSelect = null
  const prisma = {
    user: {
      create: async () => user,
    },
    appointment: {
      findMany: async ({ select }) => {
        capturedSelect = select
        return []
      },
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'a-strong-password-123',
        firstName: user.firstName,
        lastName: user.lastName,
      }),
    })
    const cookie = registration.headers.get('set-cookie').split(';')[0]
    const response = await fetch(`${baseUrl}/api/appointments`, {
      headers: { Cookie: cookie },
    })

    assert.equal(response.status, 200)
    assert.deepEqual(capturedSelect, {
      id: true,
      appointmentDate: true,
      startTime: true,
      status: true,
      tokenNumber: true,
      patientAge: true,
      healthIssue: true,
      estimatedStartTime: true,
      patient: { select: { id: true } },
      doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { id: true, name: true } },
      medicalHistory: {
        select: {
          id: true,
          symptoms: true,
          diagnosis: true,
          prescriptions: true,
          notes: true,
          followUpDate: true,
          createdAt: true,
        },
      },
    })
  })
})

test('patient appointments endpoint includes servingTokenNumber for active bookings', async () => {
  const user = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'patient-tracker@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'PATIENT',
    whatsappConsent: false,
  }
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const appointmentDate = new Date('2026-12-07T00:00:00.000Z')
  let callIndex = 0
  const prisma = {
    user: {
      create: async () => user,
    },
    appointment: {
      findMany: async () => {
        callIndex += 1
        if (callIndex === 1) {
          return [{
            id: '11111111-1111-4111-8111-111111111111',
            appointmentDate,
            startTime: new Date('2026-12-07T04:30:00.000Z'),
            status: 'IN_QUEUE',
            tokenNumber: 5,
            estimatedStartTime: new Date('2026-12-07T04:45:00.000Z'),
            patient: { id: user.id },
            doctor: { id: doctorId, user: { firstName: 'Maya', lastName: 'Sen' } },
            specialty: { id: '00000000-0000-4000-8000-000000000001', name: 'Ophthalmology' },
          }]
        }
        return [
          { doctorId, appointmentDate, status: 'IN_QUEUE', tokenNumber: 4 },
          { doctorId, appointmentDate, status: 'IN_CONSULTATION', tokenNumber: 3 },
        ]
      },
    },
  }

  await withApp(prisma, async (baseUrl) => {
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'a-strong-password-123',
        firstName: user.firstName,
        lastName: user.lastName,
      }),
    })
    const cookie = registration.headers.get('set-cookie').split(';')[0]
    const response = await fetch(`${baseUrl}/api/appointments`, {
      headers: { Cookie: cookie },
    })
    const payload = await response.json()

    assert.equal(response.status, 200)
    assert.equal(payload.appointments[0].tokenNumber, 5)
    assert.equal(payload.appointments[0].servingTokenNumber, 3)
  })
})

test('doctor can update symptoms, medications, and treatment notes post-consultation', async () => {
  const doctorUserId = '7c7cfdfb-100f-45bf-b642-35b21ade30b1'
  const doctorProfileId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const appointmentId = '11111111-1111-4111-8111-111111111111'
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  let updatedRecordData = null
  const prisma = {
    doctorProfile: {
      findUnique: async () => ({ id: doctorProfileId }),
    },
    appointment: {
      findUnique: async () => ({
        id: appointmentId,
        doctorId: doctorProfileId,
        patientId,
        appointmentDate: new Date('2026-12-07T00:00:00.000Z'),
        endTime: new Date('2026-12-07T05:00:00.000Z'),
        status: 'COMPLETED',
        tokenNumber: 1,
      }),
    },
    medicalHistory: {
      findUnique: async () => ({ id: '22222222-2222-4222-8222-222222222222' }),
      findFirst: async () => null,
      update: async ({ data }) => {
        updatedRecordData = data
        return {
          id: '22222222-2222-4222-8222-222222222222',
          appointmentId,
          patientId,
          doctorId: doctorProfileId,
          ...data,
          createdAt: new Date('2026-12-07T05:10:00.000Z'),
        }
      },
    },
    $queryRaw: async () => [{ id: doctorProfileId }],
    $transaction: async (callback) => callback(prisma),
  }

  const { default: jwt } = await import('jsonwebtoken')
  const doctorToken = jwt.sign(
    { role: 'DOCTOR' },
    process.env.JWT_SECRET,
    { subject: doctorUserId, issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/doctor/records/${appointmentId}`, {
      method: 'PUT',
      headers: { Cookie: `clinic_session=${doctorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symptoms: 'Updated mild headache',
        diagnosis: 'Tension headache',
        prescriptions: 'Paracetamol 500mg after food',
        notes: 'Hydration and rest for 48 hours',
        followUpDate: null,
      }),
    })
    const payload = await response.json()

    assert.equal(response.status, 200)
    assert.equal(updatedRecordData.symptoms, 'Updated mild headache')
    assert.equal(updatedRecordData.prescriptions, 'Paracetamol 500mg after food')
    assert.equal(updatedRecordData.notes, 'Hydration and rest for 48 hours')
    assert.equal(payload.wasUpdate, true)
    assert.equal(payload.appointment.status, 'COMPLETED')
  })
})
