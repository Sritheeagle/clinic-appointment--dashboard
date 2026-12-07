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

test('admin doctor stats and analytics filter active doctors with active specialties', async () => {
  const capturedWhere = []
  let capturedAppointmentWhere = null
  const prisma = {
    specialty: { count: async () => 3 },
    doctorProfile: {
      count: async (args) => {
        capturedWhere.push(args?.where ?? null)
        if (!args?.where) return 5
        if (args.where.isAvailable) return 2
        return 3
      },
    },
    appointment: {
      groupBy: async ({ where }) => {
        capturedAppointmentWhere = where
        return [
          { status: 'CONFIRMED', _count: { _all: 2 } },
          { status: 'IN_QUEUE', _count: { _all: 1 } },
          { status: 'COMPLETED', _count: { _all: 4 } },
        ]
      },
    },
  }
  const token = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const [statsRes, analyticsRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/doctors/stats`, { headers: { Cookie: `clinic_session=${token}` } }),
      fetch(`${baseUrl}/api/admin/analytics`, { headers: { Cookie: `clinic_session=${token}` } }),
    ])

    assert.equal(statsRes.status, 200)
    assert.deepEqual(await statsRes.json(), {
      activeDoctors: 3,
      inactiveDoctors: 2,
      availableDoctors: 2,
      totalDoctors: 5,
    })

    assert.equal(analyticsRes.status, 200)
    const analytics = await analyticsRes.json()
    assert.equal(analytics.activeDoctors, 3)
    assert.equal(analytics.inactiveDoctors, 2)
    assert.equal(analytics.availableDoctors, 2)
    assert.deepEqual(capturedAppointmentWhere.status, {
      in: ['PENDING', 'CONFIRMED', 'IN_QUEUE', 'IN_CONSULTATION'],
    })
    assert.equal(analytics.appointmentsToday.CONFIRMED, 2)
    assert.equal(analytics.appointmentsToday.IN_QUEUE, 1)
    assert.equal(analytics.appointmentsToday.COMPLETED, 0)
    assert.equal(analytics.appointmentsToday.CANCELLED, 0)
    assert.equal(analytics.appointmentsToday.NO_SHOW, 0)
    assert.deepEqual(capturedWhere.slice(0, 3), [
      null,
      { user: { isActive: true }, specialty: { isActive: true } },
      { isAvailable: true, user: { isActive: true }, specialty: { isActive: true } },
    ])
  })
})

test('admin can toggle doctor isActive status and delete unused doctor', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const userId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  let updatedState = null
  let deletedUserId = null
  const prisma = {
    doctorProfile: {
      findUnique: async ({ where }) => (where.id === doctorId ? { id: doctorId, userId } : null),
    },
    user: {
      update: async ({ where, data }) => {
        updatedState = { where, data }
        return { id: where.id, isActive: data.isActive }
      },
      delete: async ({ where }) => {
        deletedUserId = where.id
        return { id: where.id }
      },
    },
    appointment: { count: async () => 0 },
    medicalHistory: { count: async () => 0 },
  }
  const token = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const toggleRes = await fetch(`${baseUrl}/api/admin/doctors/${doctorId}/status`, {
      method: 'PATCH',
      headers: { Cookie: `clinic_session=${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false }),
    })

    assert.equal(toggleRes.status, 200)
    assert.deepEqual(updatedState, { where: { id: userId }, data: { isActive: false } })
    assert.deepEqual(await toggleRes.json(), {
      doctor: { id: doctorId, userId, isActive: false },
    })

    const deleteRes = await fetch(`${baseUrl}/api/admin/doctors/${doctorId}`, {
      method: 'DELETE',
      headers: { Cookie: `clinic_session=${token}` },
    })

    assert.equal(deleteRes.status, 200)
    assert.equal(deletedUserId, userId)
    assert.deepEqual(await deleteRes.json(), { deleted: true, id: doctorId })
  })
})
