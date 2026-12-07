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

function buildTextWebhook(body, from = '919876543210', name = 'Asha Rao') {
  return {
    entry: [{
      changes: [{
        value: {
          contacts: [{ profile: { name } }],
          messages: [{ from, type: 'text', text: { body } }],
        },
      }],
    }],
  }
}

function buildInteractiveWebhook(interactive, from = '919876543210', name = 'Asha Rao') {
  return {
    entry: [{
      changes: [{
        value: {
          contacts: [{ profile: { name } }],
          messages: [{ from, type: 'interactive', interactive }],
        },
      }],
    }],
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

test('POST /api/webhooks/whatsapp executes full interactive Quick Reply -> Doctor List -> Slot List -> OP Booking flow', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const todayKey = new Date().toISOString().slice(0, 10)
  const tomorrowKey = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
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
      findMany: async ({ where }) => {
        if (where?.schedules) {
          return [{
            ...doctorRecord,
            user: { id: 'doc-user-1', firstName: 'Maya', lastName: 'Sen' },
          }]
        }
        return [doctorRecord]
      },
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

  const prevEnv = {
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  process.env.META_ACCESS_TOKEN = 'test-access-token'
  process.env.META_PHONE_NUMBER_ID = '1515757541601430'
  process.env.META_GRAPH_API_VERSION = 'v27.0'
  process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
  process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
  process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

  const originalFetch = globalThis.fetch
  const metaPayloads = []

  try {
    await withApp(prisma, async (baseUrl) => {
      globalThis.fetch = async (url, init) => {
        if (String(url).startsWith('https://graph.facebook.com/')) {
          metaPayloads.push(JSON.parse(init.body))
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.test' }] }), { status: 200 })
        }
        return originalFetch(url, init)
      }

      // Step 1: Greeting -> Quick Reply buttons
      const step1 = await originalFetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildTextWebhook('Hi')),
      })
      assert.equal(step1.status, 200)
      assert.equal((await step1.json()).status, 'greeting_sent')
      assert.equal(metaPayloads[0].type, 'interactive')
      assert.equal(metaPayloads[0].interactive.type, 'button')
      assert.equal(metaPayloads[0].interactive.action.buttons[0].reply.title, 'OP Availability')
      assert.equal(metaPayloads[0].interactive.action.buttons[1].reply.title, 'Yes')

      // Step 2: Tap Yes -> Doctor List Message
      const step2 = await originalFetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildInteractiveWebhook({
          type: 'button_reply',
          button_reply: { id: 'op_yes', title: 'Yes' },
        })),
      })
      assert.equal(step2.status, 200)
      const step2Body = await step2.json()
      assert.equal(step2Body.status, 'doctor_list_sent')
      assert.equal(metaPayloads[1].type, 'interactive')
      assert.equal(metaPayloads[1].interactive.type, 'list')
      const doctorRow = metaPayloads[1].interactive.action.sections[0].rows[0]
      assert.ok(doctorRow.id.startsWith(`doc:${doctorId}:`))
      assert.ok(doctorRow.title.length <= 24)
      assert.ok([todayKey, tomorrowKey].includes(step2Body.date))

      // Step 3: Tap Doctor -> Slot List Message
      const step3 = await originalFetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildInteractiveWebhook({
          type: 'list_reply',
          list_reply: { id: doctorRow.id, title: doctorRow.title },
        })),
      })
      assert.equal(step3.status, 200)
      const step3Body = await step3.json()
      assert.equal(step3Body.status, 'slot_list_sent')
      assert.equal(metaPayloads[2].type, 'interactive')
      assert.equal(metaPayloads[2].interactive.type, 'list')
      const slotRow = metaPayloads[2].interactive.action.sections[0].rows[0]
      assert.ok(slotRow.id.startsWith(`slot:${doctorId}:${step2Body.date}:`))
      assert.ok(slotRow.title.length <= 24)

      // Step 4: Tap Slot -> Creates Appointment & Sends OP Token
      const step4 = await originalFetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildInteractiveWebhook({
          type: 'list_reply',
          list_reply: { id: slotRow.id, title: slotRow.title },
        })),
      })
      assert.equal(step4.status, 200)
      const step4Body = await step4.json()
      assert.equal(step4Body.status, 'booked')
      assert.equal(step4Body.tokenNumber, 1)
      assert.equal(createdAppointmentData.patientId, patientId)
      assert.equal(createdAppointmentData.doctorId, doctorId)
      assert.equal(createdAppointmentData.status, 'CONFIRMED')
      assert.equal(metaPayloads[3].type, 'text')
      assert.match(metaPayloads[3].text.body, /#1/)
    })
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
