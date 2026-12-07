import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createApp } from './app.ts'
import { parseWhatsAppBookingMessage } from './webhooks.ts'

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

test('parseWhatsAppBookingMessage extracts patient, doctor, date, and time formats', () => {
  const now = new Date('2026-12-07T04:00:00.000Z')
  assert.deepEqual(
    parseWhatsAppBookingMessage(
      'Name: Asha Rao, Doctor: Gopi S, Date: 2026-12-08, Time: 3:30 PM',
      'Fallback',
      now,
      'UTC',
    ),
    {
      patientName: 'Asha Rao',
      doctorQuery: 'Gopi S',
      specialtyQuery: null,
      appointmentDate: '2026-12-08',
      appointmentTime: '15:30',
    },
  )

  assert.deepEqual(
    parseWhatsAppBookingMessage(
      'Book | Kiran Kumar | Dr. Maya Sen | tomorrow | 10:15',
      'Fallback',
      now,
      'UTC',
    ),
    {
      patientName: 'Kiran Kumar',
      doctorQuery: 'Maya Sen',
      specialtyQuery: null,
      appointmentDate: '2026-12-08',
      appointmentTime: '10:15',
    },
  )
})

test('GET /api/webhooks/whatsapp validates META_VERIFY_TOKEN challenge', async () => {
  const previousToken = process.env.META_VERIFY_TOKEN
  process.env.META_VERIFY_TOKEN = 'test-meta-verify-token'

  try {
    await withApp({}, async (baseUrl) => {
      const valid = await fetch(
        `${baseUrl}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-meta-verify-token&hub.challenge=challenge-999`,
      )
      assert.equal(valid.status, 200)
      assert.equal(await valid.text(), 'challenge-999')

      const invalid = await fetch(
        `${baseUrl}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=challenge-999`,
      )
      assert.equal(invalid.status, 403)
    })
  } finally {
    if (previousToken === undefined) delete process.env.META_VERIFY_TOKEN
    else process.env.META_VERIFY_TOKEN = previousToken
  }
})

test('POST /api/webhooks/whatsapp books an unauthenticated slot and returns OP token', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const futureDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)
  const schedule = {
    startTime: new Date('1970-01-01T09:00:00.000Z'),
    endTime: new Date('1970-01-01T17:00:00.000Z'),
    breakStart: null,
    breakEnd: null,
    slotDurationMinutes: 30,
  }
  const doctorRecord = {
    id: doctorId,
    specialtyId,
    isAvailable: true,
    user: { isActive: true, firstName: 'Maya', lastName: 'Sen' },
    specialty: { id: specialtyId, name: 'Dentistry', isActive: true },
    schedules: [schedule],
  }
  let createdAppointmentData = null
  const prisma = {
    doctorProfile: {
      findMany: async () => [doctorRecord],
      findUnique: async () => doctorRecord,
    },
    user: {
      findUnique: async () => ({
        id: patientId,
        firstName: 'Asha',
        lastName: 'Rao',
        role: 'PATIENT',
        isActive: true,
        whatsappConsent: true,
      }),
    },
    appointment: {
      findMany: async () => [],
      findFirst: async () => null,
      create: async ({ data }) => {
        createdAppointmentData = data
        return {
          id: '11111111-1111-4111-8111-111111111111',
          ...data,
          estimatedStartTime: null,
          patient: { id: patientId, firstName: 'Asha', lastName: 'Rao', phone: '+919876543210', whatsappConsent: true },
          doctor: { id: doctorId, user: { firstName: 'Maya', lastName: 'Sen' } },
          specialty: { id: specialtyId, name: 'Dentistry' },
        }
      },
    },
    notificationOutbox: {
      createMany: async () => ({ count: 1 }),
    },
    $queryRaw: async () => [{ id: doctorId }],
    $transaction: async (callback) => callback(prisma),
  }

  await withApp(prisma, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entry: [{
          changes: [{
            value: {
              contacts: [{ profile: { name: 'Asha Rao' } }],
              messages: [{
                from: '919876543210',
                type: 'text',
                text: { body: `Name: Asha Rao, Doctor: Maya Sen, Date: ${futureDate}, Time: 10:00` },
              }],
            },
          }],
        }],
      }),
    })
    const payload = await response.json()

    assert.equal(response.status, 200)
    assert.equal(payload.status, 'booked')
    assert.equal(payload.tokenNumber, 1)
    assert.equal(createdAppointmentData.patientId, patientId)
    assert.equal(createdAppointmentData.doctorId, doctorId)
    assert.equal(createdAppointmentData.tokenNumber, 1)
    assert.equal(createdAppointmentData.status, 'CONFIRMED')
  })
})
