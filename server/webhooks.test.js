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

function createInMemoryWebhookPrisma({ doctorId, specialtyId, patientId, existingUsersByPhone }) {
  const sessions = new Map()
  const appointments = []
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

  const prisma = {
    sessions,
    appointments,
    whatsAppBookingSession: {
      findUnique: async ({ where }) => sessions.get(where.phone) ?? null,
      upsert: async ({ where, create, update }) => {
        const next = sessions.has(where.phone)
          ? { ...sessions.get(where.phone), ...update }
          : { ...create }
        sessions.set(where.phone, next)
        return next
      },
      update: async ({ where, data }) => {
        const next = { ...sessions.get(where.phone), ...data }
        sessions.set(where.phone, next)
        return next
      },
      deleteMany: async ({ where }) => {
        sessions.delete(where.phone)
        return { count: 1 }
      },
    },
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
      findUnique: async ({ where }) => existingUsersByPhone.get(where.phone) ?? null,
      create: async ({ data }) => {
        const created = {
          id: patientId,
          ...data,
          isActive: true,
        }
        existingUsersByPhone.set(data.phone, created)
        return created
      },
      update: async ({ where, data }) => {
        for (const [phone, user] of existingUsersByPhone.entries()) {
          if (user.id === where.id) {
            const updated = { ...user, ...data }
            existingUsersByPhone.set(phone, updated)
            return updated
          }
        }
        return null
      },
    },
    appointment: {
      findMany: async () => [],
      findFirst: async () => (appointments.length ? { tokenNumber: appointments.length } : null),
      create: async ({ data }) => {
        const record = {
          id: `11111111-1111-4111-8111-11111111111${appointments.length + 1}`,
          ...data,
          estimatedStartTime: null,
          patient: {
            id: data.patientId,
            firstName: 'Asha',
            lastName: 'Rao',
            phone: data.patientMobile ?? '+919876543210',
            whatsappConsent: true,
          },
          doctor: { id: doctorId, user: { firstName: 'Maya', lastName: 'Sen' } },
          specialty: { id: specialtyId, name: 'Dentistry' },
        }
        appointments.push(record)
        return record
      },
    },
    notificationOutbox: {
      createMany: async () => ({ count: 1 }),
    },
    $queryRaw: async () => [{ id: doctorId }],
    $transaction: async (callback) => callback(prisma),
  }

  return prisma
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

test('POST /api/webhooks/whatsapp collects Name->Age->Mobile->Issue and handles Confirmed, Pending, and Mismatch', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const existingUsersByPhone = new Map([
    ['+919876543210', {
      id: patientId,
      firstName: 'Asha',
      lastName: 'Rao',
      role: 'PATIENT',
      isActive: true,
      whatsappConsent: true,
    }],
  ])
  const prisma = createInMemoryWebhookPrisma({
    doctorId,
    specialtyId,
    patientId,
    existingUsersByPhone,
  })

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

      const sendPost = async (body) => {
        const response = await originalFetch(`${baseUrl}/api/webhooks/whatsapp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        return { status: response.status, json: await response.json() }
      }

      // 1. Greeting -> Quick Reply -> Doctor List -> Slot List
      const hi = await sendPost(buildTextWebhook('Hi'))
      assert.equal(hi.status, 200)
      assert.equal(hi.json.status, 'greeting_sent')

      const yes = await sendPost(buildInteractiveWebhook({
        type: 'button_reply',
        button_reply: { id: 'op_yes', title: 'Yes' },
      }))
      assert.equal(yes.json.status, 'doctor_list_sent')
      const doctorRow = metaPayloads.at(-1).interactive.action.sections[0].rows[0]

      const doc = await sendPost(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: doctorRow.id, title: doctorRow.title },
      }))
      assert.equal(doc.json.status, 'slot_list_sent')
      const slotRow = metaPayloads.at(-1).interactive.action.sections[0].rows[0]

      // 2. Tap Slot -> Starts Sequential Data Collection -> CONFIRMED
      const tapSlot = await sendPost(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: slotRow.id, title: slotRow.title },
      }))
      assert.equal(tapSlot.json.status, 'collecting_name')
      assert.equal((await sendPost(buildTextWebhook('Asha Rao'))).json.status, 'collecting_age')
      assert.equal((await sendPost(buildTextWebhook('29'))).json.status, 'collecting_mobile')
      assert.equal((await sendPost(buildTextWebhook('+919876543210'))).json.status, 'collecting_health_issue')

      const confirmed = await sendPost(buildTextWebhook('Toothache for 2 days'))
      assert.equal(confirmed.status, 200)
      assert.equal(confirmed.json.status, 'booked')
      assert.equal(confirmed.json.bookingStatus, 'CONFIRMED')
      assert.equal(confirmed.json.tokenNumber, 1)
      assert.equal(prisma.appointments[0].patientAge, 29)
      assert.equal(prisma.appointments[0].healthIssue, 'Toothache for 2 days')
      assert.match(metaPayloads.at(-1).text.body, /Status: CONFIRMED/)
      assert.equal(prisma.sessions.get('+919876543210')?.step, 'COMPLETED')

      // Conversational replies after COMPLETED booking acknowledge cleanly without restarting booking flow
      const thanks = await sendPost(buildTextWebhook('Thank you'))
      assert.equal(thanks.status, 200)
      assert.equal(thanks.json.status, 'acknowledged')
      assert.equal(prisma.appointments.length, 1)
      assert.equal(prisma.sessions.get('+919876543210')?.step, 'COMPLETED')
      assert.match(metaPayloads.at(-1).text.body, /You're welcome! Your Carepoint OP appointment/)

      const okReply = await sendPost(buildTextWebhook('Ok thanks 🙏'))
      assert.equal(okReply.status, 200)
      assert.equal(okReply.json.status, 'acknowledged')
      assert.equal(prisma.appointments.length, 1)

      // 3. MISMATCH when provided name does not match existing clinic record
      await sendPost(buildInteractiveWebhook({ type: 'list_reply', list_reply: { id: slotRow.id, title: slotRow.title } }))
      await sendPost(buildTextWebhook('Wrong Name'))
      await sendPost(buildTextWebhook('40'))
      await sendPost(buildTextWebhook('+919876543210'))
      const mismatch = await sendPost(buildTextWebhook('Fever'))
      assert.equal(mismatch.json.status, 'mismatch')
      assert.match(metaPayloads.at(-1).interactive.body.text, /Mismatch Alert/)

      // 4. PENDING when booking with an unverified alternate mobile
      await sendPost(buildInteractiveWebhook({ type: 'list_reply', list_reply: { id: slotRow.id, title: slotRow.title } }))
      await sendPost(buildTextWebhook('Ramesh Babu'))
      await sendPost(buildTextWebhook('52'))
      await sendPost(buildTextWebhook('9123456789'))
      const pending = await sendPost(buildTextWebhook('Knee pain'))
      assert.equal(pending.json.status, 'pending')
      assert.equal(pending.json.bookingStatus, 'PENDING')
      assert.equal(prisma.appointments[1].status, 'PENDING')
      assert.equal(prisma.appointments[1].patientAge, 52)
      assert.equal(prisma.appointments[1].patientMobile, '+919123456789')
      assert.equal(prisma.appointments[1].healthIssue, 'Knee pain')
      assert.match(metaPayloads.at(-1).text.body, /PENDING VERIFICATION/)
    })
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
