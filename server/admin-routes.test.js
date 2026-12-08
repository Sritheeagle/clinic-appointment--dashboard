import assert from 'node:assert/strict'
import { once } from 'node:events'
import bcrypt from 'bcryptjs'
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

test('admin analytics includes totalOpsToday and doctor list tracks patientsSeenToday', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const doctorUser = {
    id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
    email: 'doctor@example.test',
    username: 'dr.rao',
    phone: '+919876543210',
    firstName: 'Asha',
    lastName: 'Rao',
    role: 'DOCTOR',
    isActive: true,
    lastLoginAt: null,
    passwordResetAt: null,
    createdAt: '2026-12-07T00:00:00.000Z',
    doctorProfile: {
      id: doctorId,
      isAvailable: true,
      averageConsultationMinutes: 15,
      schedules: [],
      specialty: { id: 'c0d0e420-17f0-4d95-8418-6e8f61053791', name: 'Dentistry' },
    },
  }
  const prisma = {
    specialty: { count: async () => 2 },
    doctorProfile: { count: async () => 1 },
    user: { findMany: async () => [doctorUser] },
    appointment: {
      count: async () => 5,
      groupBy: async ({ where }) => {
        const rows = [
          { doctorId, status: 'CONFIRMED', _count: { _all: 2 } },
          { doctorId, status: 'COMPLETED', _count: { _all: 5 } },
        ]
        const allowed = where?.status?.in
        return allowed ? rows.filter((entry) => allowed.includes(entry.status)) : rows
      },
    },
    passwordResetRequest: {
      count: async () => 1,
      findMany: async () => [],
    },
  }
  const token = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const [analyticsRes, usersRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/analytics`, { headers: { Cookie: `clinic_session=${token}` } }),
      fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: `clinic_session=${token}` } }),
    ])

    const analytics = await analyticsRes.json()
    const { users } = await usersRes.json()

    assert.equal(analyticsRes.status, 200)
    assert.equal(analytics.completedToday, 5)
    assert.equal(analytics.totalOpsToday, 7)
    assert.equal(analytics.openPasswordResetRequests, 1)
    assert.equal(users[0].doctorProfile.patientsSeenToday, 5)
    assert.deepEqual(users[0].doctorProfile.currentQueue, {
      confirmed: 2,
      inQueue: 0,
      inConsultation: 0,
    })
  })
})

test('doctor forgot password notifies admin and admin password overwrite resolves request', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const userId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const adminId = '7c7cfdfb-100f-45bf-b642-35b21ade30b1'
  const requests = []
  let doctorUser = {
    id: userId,
    email: 'dr.forgot@example.test',
    username: 'dr.forgot',
    phone: '+919876543210',
    passwordHash: await bcrypt.hash('InitialSecret123!', 10),
    firstName: 'Kiran',
    lastName: 'Sethi',
    role: 'DOCTOR',
    whatsappConsent: false,
    isActive: true,
    lastLoginAt: null,
    passwordResetAt: null,
  }

  const prisma = {
    doctorProfile: {
      findUnique: async ({ where }) => (where.id === doctorId ? { id: doctorId, userId } : null),
    },
    user: {
      findUnique: async ({ where }) => {
        if (where.email === doctorUser.email || where.username === doctorUser.username || where.id === userId) {
          return doctorUser
        }
        return null
      },
      update: async ({ data }) => {
        doctorUser = { ...doctorUser, ...data }
        return doctorUser
      },
    },
    passwordResetRequest: {
      create: async ({ data }) => {
        const entry = {
          id: '11111111-1111-4111-8111-111111111111',
          ...data,
          createdAt: new Date().toISOString(),
          resolvedAt: null,
          user: {
            id: doctorUser.id,
            email: doctorUser.email,
            username: doctorUser.username,
            firstName: doctorUser.firstName,
            lastName: doctorUser.lastName,
            role: doctorUser.role,
            isActive: doctorUser.isActive,
            lastLoginAt: doctorUser.lastLoginAt,
            passwordResetAt: doctorUser.passwordResetAt,
            doctorProfile: { id: doctorId, specialty: { name: 'Dentistry' } },
          },
        }
        requests.push(entry)
        return entry
      },
      findMany: async () => requests,
      updateMany: async ({ where, data }) => {
        for (const entry of requests) {
          if (entry.userId === where.userId && entry.status === where.status) {
            Object.assign(entry, data)
          }
        }
        return { count: 1 }
      },
    },
  }

  const adminToken = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: adminId, issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'dr.forgot@example.test', note: 'Locked out' }),
    })
    assert.equal(forgotRes.status, 200)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].status, 'OPEN')

    const alertsRes = await fetch(`${baseUrl}/api/admin/password-reset-requests`, {
      headers: { Cookie: `clinic_session=${adminToken}` },
    })
    assert.equal(alertsRes.status, 200)
    const alertsPayload = await alertsRes.json()
    assert.equal(alertsPayload.requests[0].requestedIdentifier, 'dr.forgot@example.test')

    const credRes = await fetch(`${baseUrl}/api/admin/doctors/${doctorId}/credentials`, {
      method: 'PATCH',
      headers: { Cookie: `clinic_session=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'dr.kiran.new' }),
    })
    assert.equal(credRes.status, 200)
    assert.equal(doctorUser.username, 'dr.kiran.new')

    const resetRes = await fetch(`${baseUrl}/api/admin/doctors/${doctorId}/password`, {
      method: 'PATCH',
      headers: { Cookie: `clinic_session=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'NewAdminPassword!99' }),
    })
    assert.equal(resetRes.status, 200)
    assert.equal(requests[0].status, 'RESOLVED')

    const doctorLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'dr.kiran.new', password: 'NewAdminPassword!99' }),
    })
    assert.equal(doctorLoginRes.status, 200)
  })
})

test('admin can force-delete doctor with records and run demo-cleanup', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const userId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const deletedOps = []
  const prisma = {
    $transaction: async (callback) => callback({
      medicalHistory: {
        deleteMany: async () => {
          deletedOps.push('history')
          return { count: 1 }
        },
      },
      appointment: {
        deleteMany: async () => {
          deletedOps.push('appointments')
          return { count: 2 }
        },
      },
      user: {
        delete: async () => {
          deletedOps.push('user')
          return { id: userId }
        },
        deleteMany: async () => {
          deletedOps.push('users')
          return { count: 2 }
        },
      },
      specialty: {
        deleteMany: async () => {
          deletedOps.push('specialties')
          return { count: 1 }
        },
      },
      whatsAppBookingSession: {
        deleteMany: async () => {
          deletedOps.push('sessions')
          return { count: 1 }
        },
      },
    }),
    doctorProfile: {
      findUnique: async ({ where }) => (where.id === doctorId ? { id: doctorId, userId } : null),
    },
    user: {
      findMany: async () => [{ id: userId, phone: '+15550000000', role: 'DOCTOR', doctorProfile: { id: doctorId } }],
    },
  }
  const adminToken = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const forceRes = await fetch(`${baseUrl}/api/admin/doctors/${doctorId}?force=true`, {
      method: 'DELETE',
      headers: { Cookie: `clinic_session=${adminToken}` },
    })
    assert.equal(forceRes.status, 200)
    assert.deepEqual(await forceRes.json(), { deleted: true, forced: true, id: doctorId })

    const cleanupRes = await fetch(`${baseUrl}/api/admin/demo-cleanup`, {
      method: 'POST',
      headers: {
        Cookie: `clinic_session=${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ includeWhatsAppPatients: true }),
    })
    assert.equal(cleanupRes.status, 200)
    const cleanupData = await cleanupRes.json()
    assert.equal(cleanupData.cleaned, true)
    assert.equal(cleanupData.deletedUsersCount, 2)
    assert.equal(cleanupData.deletedAppointmentCount, 2)
    assert.equal(cleanupData.deletedSessionsCount, 1)
    assert.equal(cleanupData.deletedSpecialtiesCount, 1)

    const wipeRes = await fetch(`${baseUrl}/api/admin/demo-cleanup`, {
      method: 'POST',
      headers: {
        Cookie: `clinic_session=${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ wipeAllNonAdmin: true }),
    })
    assert.equal(wipeRes.status, 200)
    const wipeData = await wipeRes.json()
    assert.equal(wipeData.cleaned, true)
    assert.equal(wipeData.deletedUsersCount, 2)
  })
})

test('admin doctor onboarding provisions default Monday-Saturday OP schedules automatically', async () => {
  let capturedCreateData = null
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const prisma = {
    $transaction: async (callback) => callback({
      user: {
        create: async ({ data }) => {
          capturedCreateData = data
          return {
            id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
            email: data.email,
            firstName: data.firstName,
            lastName: data.lastName,
            role: data.role,
            doctorProfile: { id: 'c8cc692b-553b-44e1-b731-6e25b4bde0a8', specialtyId },
          }
        },
      },
    }),
  }
  const adminToken = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: `clinic_session=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Kavya',
        lastName: 'Reddy',
        email: 'dr.kavya@clinic.com',
        phone: '+919876543210',
        password: 'DoctorSecurePass!1',
        role: 'DOCTOR',
        specialtyId,
      }),
    })

    assert.equal(response.status, 201)
    assert.equal(capturedCreateData.doctorProfile.create.specialtyId, specialtyId)
    assert.deepEqual(
      capturedCreateData.doctorProfile.create.schedules.create.map((entry) => entry.dayOfWeek),
      [1, 2, 3, 4, 5, 6],
    )
  })
})

test('saving doctor Monday slot duration persists across reads without altering other weekdays or doctors', async () => {
  const doc1ProfileId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const doc2ProfileId = 'd9dd7a3c-664c-45f2-9842-7f36c5cef1b9'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const makeScheduleRow = (doctorId, dayOfWeek, slotDurationMinutes = 15) => ({
    id: `sched-${doctorId}-${dayOfWeek}`,
    doctorId,
    dayOfWeek,
    startTime: new Date(Date.UTC(1970, 0, 1, 9, 0)),
    endTime: new Date(Date.UTC(1970, 0, 1, 17, 0)),
    breakStart: new Date(Date.UTC(1970, 0, 1, 12, 0)),
    breakEnd: new Date(Date.UTC(1970, 0, 1, 13, 0)),
    slotDurationMinutes,
  })
  const schedules = [
    makeScheduleRow(doc1ProfileId, 1, 15),
    makeScheduleRow(doc1ProfileId, 2, 15),
    makeScheduleRow(doc2ProfileId, 1, 15),
  ]
  const usersList = [
    {
      id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf',
      email: 'dummy.one@clinic.test',
      username: null,
      phone: '+15550101111',
      firstName: 'Dummy',
      lastName: 'One',
      role: 'DOCTOR',
      isActive: true,
      lastLoginAt: null,
      passwordResetAt: null,
      createdAt: '2026-12-07T00:00:00.000Z',
      doctorProfile: {
        id: doc1ProfileId,
        isAvailable: true,
        averageConsultationMinutes: 15,
        specialty: { id: specialtyId, name: 'Dentistry' },
      },
    },
    {
      id: '87bae10c-745b-4b37-a54b-2ebe3ab90aae',
      email: 'dummy.two@clinic.test',
      username: null,
      phone: '+15550102222',
      firstName: 'Dummy',
      lastName: 'Two',
      role: 'DOCTOR',
      isActive: true,
      lastLoginAt: null,
      passwordResetAt: null,
      createdAt: '2026-12-07T00:00:00.000Z',
      doctorProfile: {
        id: doc2ProfileId,
        isAvailable: true,
        averageConsultationMinutes: 15,
        specialty: { id: specialtyId, name: 'Dentistry' },
      },
    },
  ]

  const prisma = {
    doctorSchedule: {
      upsert: async ({ where, create, update }) => {
        const { doctorId, dayOfWeek } = where.doctorId_dayOfWeek
        const index = schedules.findIndex((entry) => entry.doctorId === doctorId && entry.dayOfWeek === dayOfWeek)
        if (index >= 0) {
          schedules[index] = { ...schedules[index], ...update }
          return schedules[index]
        }
        const created = { id: `sched-${doctorId}-${dayOfWeek}`, ...create }
        schedules.push(created)
        return created
      },
    },
    doctorProfile: {
      findUnique: async ({ where }) => {
        const found = usersList.find((user) => user.doctorProfile.id === where.id)
        return found ? { id: found.doctorProfile.id, userId: found.id } : null
      },
      update: async ({ where, data }) => {
        const found = usersList.find((user) => user.doctorProfile.id === where.id)
        if (found) Object.assign(found.doctorProfile, data)
        return found?.doctorProfile
      },
    },
    user: {
      findMany: async () => usersList.map((user) => ({
        ...user,
        doctorProfile: {
          ...user.doctorProfile,
          schedules: schedules.filter((entry) => entry.doctorId === user.doctorProfile.id),
        },
      })),
    },
    appointment: {
      groupBy: async () => [],
      count: async ({ where }) => (where?.doctorId === doc1ProfileId ? 1 : 0),
    },
    medicalHistory: { count: async () => 0 },
  }
  const adminToken = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const saveRes = await fetch(`${baseUrl}/api/admin/doctors/${doc1ProfileId}/schedule/1`, {
      method: 'PUT',
      headers: { Cookie: `clinic_session=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        startTime: '09:00',
        endTime: '17:00',
        breakStart: '12:00',
        breakEnd: '13:00',
        slotDurationMinutes: 20,
      }),
    })
    assert.equal(saveRes.status, 200)
    assert.equal((await saveRes.json()).schedule.slotDurationMinutes, 20)

    const invalidRes = await fetch(`${baseUrl}/api/admin/doctors/${doc1ProfileId}/schedule/1`, {
      method: 'PUT',
      headers: { Cookie: `clinic_session=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        startTime: '09:00',
        endTime: '17:00',
        breakStart: '12:00',
        breakEnd: '13:00',
        slotDurationMinutes: 200,
      }),
    })
    assert.equal(invalidRes.status, 400)

    const usersRes = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Cookie: `clinic_session=${adminToken}` },
    })
    assert.equal(usersRes.status, 200)
    const { users } = await usersRes.json()
    const reloadedDoc1 = users.find((entry) => entry.doctorProfile.id === doc1ProfileId)
    const reloadedDoc2 = users.find((entry) => entry.doctorProfile.id === doc2ProfileId)

    assert.equal(
      reloadedDoc1.doctorProfile.schedules.find((entry) => entry.dayOfWeek === 1).slotDurationMinutes,
      20,
    )
    assert.equal(
      reloadedDoc1.doctorProfile.schedules.find((entry) => entry.dayOfWeek === 2).slotDurationMinutes,
      15,
    )
    assert.equal(
      reloadedDoc2.doctorProfile.schedules.find((entry) => entry.dayOfWeek === 1).slotDurationMinutes,
      15,
    )

    // Doctor with existing appointment still rejects non-force delete
    const deleteDoc1Res = await fetch(`${baseUrl}/api/admin/doctors/${doc1ProfileId}`, {
      method: 'DELETE',
      headers: { Cookie: `clinic_session=${adminToken}` },
    })
    assert.equal(deleteDoc1Res.status, 409)
  })
})

test('admin users and analytics include per-doctor upcomingOpsCount and activeQueueTotal', async () => {
  const doc1Id = 'd1111111-1111-4111-8111-111111111111'
  const doc2Id = 'd2222222-2222-4222-8222-222222222222'
  const prisma = {
    specialty: { count: async () => 2 },
    doctorProfile: { count: async () => 2 },
    user: {
      findMany: async () => [
        {
          id: 'u1111111-1111-4111-8111-111111111111',
          email: 'doc1@example.test',
          username: 'doc1',
          phone: '+919876543211',
          firstName: 'Maya',
          lastName: 'Sen',
          role: 'DOCTOR',
          isActive: true,
          lastLoginAt: null,
          passwordResetAt: null,
          createdAt: '2026-12-07T00:00:00.000Z',
          doctorProfile: {
            id: doc1Id,
            isAvailable: true,
            averageConsultationMinutes: 15,
            schedules: [],
            specialty: { id: '00000000-0000-4000-8000-000000000003', name: 'Dentistry' },
          },
        },
        {
          id: 'u2222222-2222-4222-8222-222222222222',
          email: 'doc2@example.test',
          username: 'doc2',
          phone: '+919876543212',
          firstName: 'Demo',
          lastName: 'Doctor',
          role: 'DOCTOR',
          isActive: true,
          lastLoginAt: null,
          passwordResetAt: null,
          createdAt: '2026-12-07T00:00:00.000Z',
          doctorProfile: {
            id: doc2Id,
            isAvailable: true,
            averageConsultationMinutes: 15,
            schedules: [],
            specialty: { id: '00000000-0000-4000-8000-000000000003', name: 'Dentistry' },
          },
        },
      ],
    },
    appointment: {
      groupBy: async () => [],
      findMany: async () => [{ doctorId: doc2Id }],
      count: async ({ where }) => (where?.appointmentDate?.gt ? 1 : 0),
    },
    passwordResetRequest: {
      count: async () => 0,
      findMany: async () => [],
    },
  }
  const token = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const [usersRes, analyticsRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: `clinic_session=${token}` } }),
      fetch(`${baseUrl}/api/admin/analytics`, { headers: { Cookie: `clinic_session=${token}` } }),
    ])
    const { users } = await usersRes.json()
    const analytics = await analyticsRes.json()

    assert.equal(users.find((entry) => entry.doctorProfile.id === doc1Id).doctorProfile.upcomingOpsCount, 0)
    assert.equal(users.find((entry) => entry.doctorProfile.id === doc2Id).doctorProfile.upcomingOpsCount, 1)
    assert.equal(analytics.upcomingOpsCount, 1)
    assert.equal(analytics.activeQueueTotal, 1)
    assert.equal(analytics.totalOpsToday, 0)
  })
})

test('admin can permanently delete an OP appointment with linked payment and records', async () => {
  const apptId = 'aaaaaaaa-1111-4111-8111-111111111111'
  const deletedTables = []
  let present = true
  const prisma = {
    appointment: {
      findUnique: async ({ where }) => (
        present && where.id === apptId
          ? {
            id: apptId,
            doctorId: 'c8cc692b-553b-44e1-b731-6e25b4bde0a8',
            appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
            status: 'CONFIRMED',
          }
          : null
      ),
    },
    $transaction: async (callback) => callback({
      medicalHistory: {
        deleteMany: async () => {
          deletedTables.push('medicalHistory')
          return { count: 1 }
        },
      },
      notificationOutbox: {
        deleteMany: async () => {
          deletedTables.push('notificationOutbox')
          return { count: 1 }
        },
      },
      payment: {
        deleteMany: async () => {
          deletedTables.push('payment')
          return { count: 1 }
        },
      },
      appointment: {
        delete: async () => {
          present = false
          deletedTables.push('appointment')
          return { id: apptId }
        },
      },
    }),
  }
  const token = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const badRes = await fetch(`${baseUrl}/api/admin/appointments/not-a-uuid`, {
      method: 'DELETE',
      headers: { Cookie: `clinic_session=${token}` },
    })
    assert.equal(badRes.status, 400)

    const delRes = await fetch(`${baseUrl}/api/admin/appointments/${apptId}`, {
      method: 'DELETE',
      headers: { Cookie: `clinic_session=${token}` },
    })
    assert.equal(delRes.status, 200)
    assert.deepEqual(await delRes.json(), { deleted: true, id: apptId })
    assert.deepEqual(deletedTables, ['medicalHistory', 'notificationOutbox', 'payment', 'appointment'])

    const missingRes = await fetch(`${baseUrl}/api/admin/appointments/${apptId}`, {
      method: 'DELETE',
      headers: { Cookie: `clinic_session=${token}` },
    })
    assert.equal(missingRes.status, 404)
  })
})
