import assert from 'node:assert/strict'
import { once } from 'node:events'
import jwt from 'jsonwebtoken'
import { test } from 'node:test'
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

test('admin doctor list includes current queue counts by status', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const doctorUser = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'doctor@example.test',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'DOCTOR',
    isActive: true,
    doctorProfile: {
      id: doctorId,
      isAvailable: true,
      averageConsultationMinutes: 15,
      schedules: [],
      specialty: { id: 'c0d0e420-17f0-4d95-8418-6e8f61053791', name: 'Ophthalmology' },
    },
  }
  const prisma = {
    user: { findMany: async () => [doctorUser] },
    appointment: {
      groupBy: async () => [
        { doctorId, status: 'CONFIRMED', _count: { _all: 2 } },
        { doctorId, status: 'IN_QUEUE', _count: { _all: 3 } },
        { doctorId, status: 'IN_CONSULTATION', _count: { _all: 1 } },
      ],
    },
  }
  const token = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Cookie: `clinic_session=${token}` },
    })
    const { users } = await response.json()

    assert.equal(response.status, 200)
    assert.deepEqual(users[0].doctorProfile.currentQueue, {
      confirmed: 2,
      inQueue: 3,
      inConsultation: 1,
    })
  })
})
