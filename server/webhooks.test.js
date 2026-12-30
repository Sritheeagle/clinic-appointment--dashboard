import assert from 'node:assert/strict'
import { once } from 'node:events'
import jwt from 'jsonwebtoken'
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

function createInMemoryWebhookPrisma({
  doctorId,
  specialtyId,
  patientId,
  existingUsersByPhone,
  completedHistory = [],
}) {
  const sessions = new Map()
  const appointments = []
  const dependants = []
  const helpDeskTickets = []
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
    dependants,
    helpDeskTickets,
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
      findFirst: async ({ where } = {}) => {
        if (where?.status === 'COMPLETED') {
          return completedHistory.find((entry) => !where.patientId || entry.patientId === where.patientId) ?? null
        }
        return appointments.length ? { tokenNumber: appointments.length } : null
      },
      create: async ({ data }) => {
        const dep = data.dependantId
          ? dependants.find((entry) => entry.id === data.dependantId) ?? null
          : null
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
          dependant: dep,
          doctor: { id: doctorId, user: { firstName: 'Maya', lastName: 'Sen' } },
          specialty: { id: specialtyId, name: 'Dentistry' },
        }
        appointments.push(record)
        return record
      },
    },
    dependant: {
      findMany: async ({ where }) => dependants.filter((entry) => entry.userId === where.userId),
      findFirst: async ({ where }) => dependants.find((entry) => entry.id === where.id && entry.userId === where.userId) ?? null,
      create: async ({ data }) => {
        const created = {
          id: `dddddddd-dddd-4ddd-8ddd-ddddddddddd${dependants.length + 1}`,
          createdAt: new Date(),
          ...data,
        }
        dependants.push(created)
        return created
      },
    },
    helpDeskTicket: {
      create: async ({ data }) => {
        const created = {
          id: `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${helpDeskTickets.length + 1}`,
          createdAt: new Date(),
          resolvedAt: null,
          resolvedByUserId: null,
          ...data,
        }
        helpDeskTickets.push(created)
        return created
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

test('POST /api/webhooks/whatsapp collects Name->Gender->Age->Mobile->Issue and handles Confirmed, Pending, and Mismatch', async () => {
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
      const afterName = await sendPost(buildTextWebhook('Asha Rao'))
      assert.equal(afterName.json.status, 'collecting_gender')
      assert.equal(metaPayloads.at(-1).interactive.type, 'button')
      assert.deepEqual(
        metaPayloads.at(-1).interactive.action.buttons.map((b) => b.reply.title),
        ['Male', 'Female', 'Other'],
      )
      assert.equal((await sendPost(buildTextWebhook('invalid-gender'))).json.status, 'collecting_gender')
      assert.equal(
        (await sendPost(buildInteractiveWebhook({
          type: 'button_reply',
          button_reply: { id: 'gender_female', title: 'Female' },
        }))).json.status,
        'collecting_age',
      )
      assert.equal((await sendPost(buildTextWebhook('29'))).json.status, 'collecting_mobile')
      assert.equal((await sendPost(buildTextWebhook('+919876543210'))).json.status, 'collecting_health_issue')

      const confirmed = await sendPost(buildTextWebhook('Toothache for 2 days'))
      assert.equal(confirmed.status, 200)
      assert.equal(confirmed.json.status, 'booked')
      assert.equal(confirmed.json.bookingStatus, 'CONFIRMED')
      assert.equal(confirmed.json.tokenNumber, 1)
      assert.equal(prisma.appointments[0].patientGender, 'Female')
      assert.equal(prisma.appointments[0].patientAge, 29)
      assert.equal(prisma.appointments[0].healthIssue, 'Toothache for 2 days')
      assert.match(metaPayloads.at(-1).text.body, /Status: CONFIRMED/)
      assert.match(metaPayloads.at(-1).text.body, /Asha Rao \(Female, Age 29\)/)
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
      await sendPost(buildTextWebhook('Male'))
      await sendPost(buildTextWebhook('40'))
      await sendPost(buildTextWebhook('+919876543210'))
      const mismatch = await sendPost(buildTextWebhook('Fever'))
      assert.equal(mismatch.json.status, 'mismatch')
      assert.match(metaPayloads.at(-1).interactive.body.text, /Mismatch Alert/)
      assert.equal(prisma.sessions.get('+919876543210'), undefined)

      // Placeholder WhatsApp Test record does not block real patient booking and updates name cleanly
      existingUsersByPhone.set('+919876543299', {
        id: '98cbf21d-856c-4c48-b65c-3fcf4bca9999',
        email: 'whatsapp.919876543299@patients.carepoint.local',
        firstName: 'WhatsApp',
        lastName: 'Test',
        role: 'PATIENT',
        isActive: true,
        whatsappConsent: true,
      })
      await sendPost(buildInteractiveWebhook({ type: 'list_reply', list_reply: { id: slotRow.id, title: slotRow.title } }, '919876543299', 'Vinay M'))
      await sendPost(buildTextWebhook('Vinay M', '919876543299', 'Vinay M'))
      await sendPost(buildTextWebhook('M', '919876543299', 'Vinay M'))
      await sendPost(buildTextWebhook('25', '919876543299', 'Vinay M'))
      await sendPost(buildTextWebhook('+919876543299', '919876543299', 'Vinay M'))
      const vinayBooked = await sendPost(buildTextWebhook('Cold and cough', '919876543299', 'Vinay M'))
      assert.equal(vinayBooked.json.status, 'booked')
      assert.equal(prisma.appointments[1].patientGender, 'Male')
      assert.equal(existingUsersByPhone.get('+919876543299').firstName, 'Vinay')
      assert.equal(existingUsersByPhone.get('+919876543299').lastName, 'M')

      // 4. PENDING when booking with an unverified alternate mobile
      await sendPost(buildInteractiveWebhook({ type: 'list_reply', list_reply: { id: slotRow.id, title: slotRow.title } }))
      await sendPost(buildTextWebhook('Ramesh Babu'))
      await sendPost(buildTextWebhook('Male'))
      await sendPost(buildTextWebhook('52'))
      await sendPost(buildTextWebhook('9123456789'))
      const pending = await sendPost(buildTextWebhook('Knee pain'))
      assert.equal(pending.json.status, 'pending')
      assert.equal(pending.json.bookingStatus, 'PENDING')
      assert.equal(prisma.appointments[2].status, 'PENDING')
      assert.equal(prisma.appointments[2].patientGender, 'Male')
      assert.equal(prisma.appointments[2].patientAge, 52)
      assert.equal(prisma.appointments[2].patientMobile, '+919123456789')
      assert.equal(prisma.appointments[2].healthIssue, 'Knee pain')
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

test('WhatsApp patient details are strictly isolated to the chosen doctor in queue queries', async () => {
  const docAUserId = 'a1111111-1111-4111-8111-111111111111'
  const docAProfileId = 'a2222222-2222-4222-8222-222222222222'
  const docBUserId = 'b1111111-1111-4111-8111-111111111111'
  const docBProfileId = 'b2222222-2222-4222-8222-222222222222'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const schedule = {
    startTime: new Date('1970-01-01T09:00:00.000Z'),
    endTime: new Date('1970-01-01T17:00:00.000Z'),
    breakStart: null,
    breakEnd: null,
    slotDurationMinutes: 30,
  }
  const doctors = [
    {
      id: docAProfileId,
      userId: docAUserId,
      specialtyId,
      isAvailable: true,
      user: { id: docAUserId, isActive: true, firstName: 'Maya', lastName: 'Sen' },
      specialty: { id: specialtyId, name: 'Dentistry', isActive: true },
      schedules: [schedule],
    },
    {
      id: docBProfileId,
      userId: docBUserId,
      specialtyId,
      isAvailable: true,
      user: { id: docBUserId, isActive: true, firstName: 'Rohan', lastName: 'Kulkarni' },
      specialty: { id: specialtyId, name: 'Dentistry', isActive: true },
      schedules: [schedule],
    },
  ]
  const sessions = new Map()
  const appointments = []
  const usersByPhone = new Map()
  const prisma = {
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
      findMany: async () => doctors,
      findUnique: async ({ where }) => {
        if (where.userId) return doctors.find((entry) => entry.userId === where.userId) ?? null
        return doctors.find((entry) => entry.id === where.id) ?? null
      },
    },
    user: {
      findUnique: async ({ where }) => usersByPhone.get(where.phone) ?? null,
      create: async ({ data }) => {
        const created = { id: patientId, ...data, isActive: true }
        usersByPhone.set(data.phone, created)
        return created
      },
      update: async ({ where, data }) => ({ id: where.id, ...data }),
    },
    appointment: {
      findMany: async ({ where }) => appointments.filter((entry) => {
        if (where?.doctorId && entry.doctorId !== where.doctorId) return false
        if (where?.appointmentDate?.gt && !(entry.appointmentDate > where.appointmentDate.gt)) return false
        if (where?.appointmentDate instanceof Date && entry.appointmentDate.getTime() !== where.appointmentDate.getTime()) return false
        if (where?.status?.in && !where.status.in.includes(entry.status)) return false
        return true
      }),
      findFirst: async ({ where }) => appointments.find((entry) => entry.doctorId === where?.doctorId) ?? null,
      create: async ({ data }) => {
        const chosenDoctor = doctors.find((entry) => entry.id === data.doctorId)
        const record = {
          id: `11111111-1111-4111-8111-11111111111${appointments.length + 1}`,
          ...data,
          estimatedStartTime: null,
          patient: { id: data.patientId, firstName: 'Sita', lastName: 'Ram', phone: data.patientMobile, whatsappConsent: true },
          doctor: { id: chosenDoctor.id, user: { firstName: chosenDoctor.user.firstName, lastName: chosenDoctor.user.lastName } },
          specialty: { id: specialtyId, name: 'Dentistry' },
          medicalHistory: null,
        }
        appointments.push(record)
        return record
      },
    },
    notificationOutbox: {
      createMany: async () => ({ count: 1 }),
    },
    $queryRaw: async () => [{ id: docBProfileId }],
    $transaction: async (callback) => callback(prisma),
  }

  const docAToken = jwt.sign(
    { role: 'DOCTOR' },
    process.env.JWT_SECRET,
    { subject: docAUserId, issuer: 'clinic-api', audience: 'clinic-web' },
  )
  const docBToken = jwt.sign(
    { role: 'DOCTOR' },
    process.env.JWT_SECRET,
    { subject: docBUserId, issuer: 'clinic-api', audience: 'clinic-web' },
  )

  await withApp(prisma, async (baseUrl) => {
    const slotRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Dr. Rohan Kulkarni')),
    })
    assert.equal(slotRes.status, 200)
    assert.equal((await slotRes.json()).status, 'slot_list_sent')

    const tomorrowKey = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: `slot:${docBProfileId}:${tomorrowKey}:09:00`, title: '9:00 AM (09:00)' },
      })),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Sita Ram')),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Female')),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('31')),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('+919876543210')),
    })
    const booked = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Migraine')),
    })
    assert.equal((await booked.json()).status, 'booked')

    const ackNoSessionRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Thank you so much!', '919999888877')),
    })
    assert.equal((await ackNoSessionRes.json()).status, 'acknowledged')

    const [docAQueueRes, docBQueueRes] = await Promise.all([
      fetch(`${baseUrl}/api/queue/today`, { headers: { Cookie: `clinic_session=${docAToken}` } }),
      fetch(`${baseUrl}/api/queue/today`, { headers: { Cookie: `clinic_session=${docBToken}` } }),
    ])
    const docAQueue = await docAQueueRes.json()
    const docBQueue = await docBQueueRes.json()

    assert.equal(docAQueue.queue.length, 0)
    assert.equal(docAQueue.upcomingQueue.length, 0)
    assert.equal(docBQueue.upcomingQueue.length, 1)
    assert.equal(docBQueue.upcomingQueue[0].patient.firstName, 'Sita')
    assert.equal(docBQueue.upcomingQueue[0].patientGender, 'Female')
    assert.equal(docBQueue.upcomingQueue[0].patientAge, 31)
    assert.equal(docBQueue.upcomingQueue[0].healthIssue, 'Migraine')
  })
})

test('POST /api/webhooks/whatsapp supports Returning Patient shortcut, Emergency OP, Family OP, Session Recovery, and Help Desk', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const existingUsersByPhone = new Map([
    ['+919876543210', {
      id: patientId,
      firstName: 'Asha',
      lastName: 'Rao',
      phone: '+919876543210',
      role: 'PATIENT',
      isActive: true,
    }],
  ])

  const completedHistory = [{
    patientId,
    doctorId,
    patientGender: 'Female',
    patientAge: 34,
    healthIssue: 'Follow-up check',
  }]

  const prisma = createInMemoryWebhookPrisma({
    doctorId,
    specialtyId,
    patientId,
    existingUsersByPhone,
    completedHistory,
  })
  const futureDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)

  await withApp(prisma, async (baseUrl) => {
    // 1. Returning patient selects slot and skips straight to AWAITING_HEALTH_ISSUE
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: `doc:${doctorId}:${futureDate}`, title: 'Dr. Maya Sen' },
      })),
    })
    const pickSlotRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: `slot:${doctorId}:${futureDate}:09:30`, title: '09:30 AM' },
      })),
    })
    const pickSlotPayload = await pickSlotRes.json()
    assert.equal(pickSlotPayload.status, 'collecting_health_issue')
    assert.equal(pickSlotPayload.returningPatientShortcut, true)

    const returningBookRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Seasonal allergy')),
    })
    assert.equal((await returningBookRes.json()).status, 'booked')
    assert.equal(prisma.appointments[0].patientGender, 'Female')
    assert.equal(prisma.appointments[0].patientAge, 34)
    assert.equal(prisma.appointments[0].healthIssue, 'Seasonal allergy')

    // 2. Emergency guidance must direct to immediate human care without paid priority or automated triage
    const emergencyTextRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Emergency OP')),
    })
    assert.equal(emergencyTextRes.status, 200)
    const emergencyTextPayload = await emergencyTextRes.json()
    assert.equal(emergencyTextPayload.status, 'emergency_human_guidance_sent')
    assert.equal(emergencyTextPayload.paidPriorityRequired, false)
    assert.equal(emergencyTextPayload.automatedTriage, false)
    assert.equal(emergencyTextPayload.humanHandoffCreated, true)
    assert.equal(prisma.appointments.length, 1, 'Emergency prompt must never create an automatic paid booking')

    const emDocRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: `emg_doc:${doctorId}`, title: 'Dr. Maya Sen' },
      })),
    })
    const emDocPayload = await emDocRes.json()
    assert.equal(emDocPayload.status, 'emergency_human_guidance_sent')
    assert.equal(emDocPayload.paidPriorityRequired, false)
    assert.equal(prisma.appointments.length, 1)

    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Reset')),
    })

    // 3. Family OP flow creates a dependant and confirms booking with dependantId
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Family OP')),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: 'dep_add', title: 'Add family member' },
      })),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Arjun Rao')),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Son')),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Male')),
    })
    const depAgeRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('10')),
    })
    assert.equal((await depAgeRes.json()).status, 'doctor_list_sent')
    assert.equal(prisma.dependants.length, 1)

    // Trigger Session Recovery by saying Hi mid-session
    const recoveryPromptRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Hi')),
    })
    assert.equal((await recoveryPromptRes.json()).status, 'session_recovery_prompt')

    const resumeChoiceRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'button_reply',
        button_reply: { id: 'session_resume', title: 'Continue Booking' },
      })),
    })
    assert.equal((await resumeChoiceRes.json()).status, 'doctor_list_sent')

    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: `doc:${doctorId}:${futureDate}`, title: 'Dr. Maya Sen' },
      })),
    })
    await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildInteractiveWebhook({
        type: 'list_reply',
        list_reply: { id: `slot:${doctorId}:${futureDate}:10:00`, title: '10:00 AM' },
      })),
    })
    const depBookedRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Toothache')),
    })
    const depBookedPayload = await depBookedRes.json()
    assert.equal(depBookedPayload.status, 'booked')
    assert.match(depBookedPayload.paymentLinkUrl || '', /\/pay\//)
    assert.match(depBookedPayload.paymentLinkUrl || '', /\?sig=[a-f0-9]+/)
    assert.equal(prisma.appointments[1].dependantId, prisma.dependants[0].id)

    // 4. Help Desk fallback halts bot flow & logs ticket
    const helpRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Contact Staff')),
    })
    assert.equal((await helpRes.json()).status, 'help_desk_halted')
    assert.equal(prisma.helpDeskTickets.length, 3)
    assert.equal(prisma.helpDeskTickets[0].botStep, 'EMERGENCY_TRIAGE_HANDOFF')
    assert.equal(prisma.helpDeskTickets[2].status, 'OPEN')

    const haltedRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTextWebhook('Hello anyone there?')),
    })
    assert.equal((await haltedRes.json()).status, 'help_desk_halted')
  })
})
