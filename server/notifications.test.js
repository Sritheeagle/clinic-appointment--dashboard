import assert from 'node:assert/strict'
import { once } from 'node:events'
import jwt from 'jsonwebtoken'
import { test } from 'node:test'
import { createApp } from './app.ts'
import { NotificationType } from './generated/prisma/client.js'
import {
  formatWhatsAppNotificationFallbackText,
  getMetaConfiguration,
  getMetaVerifyToken,
  templateParameters,
  uniqueWhatsAppListTitles,
} from './notifications/meta-whatsapp.ts'

test('Meta WhatsApp stays disabled until every required setting is configured', () => {
  assert.equal(getMetaConfiguration({}), null)
  assert.throws(
    () => getMetaConfiguration({ META_ACCESS_TOKEN: 'configured' }),
    /Configure all Meta WhatsApp settings/,
  )
})

test('Meta WhatsApp booking confirmation sends strictly 4 non-medical parameters', () => {
  const payload = {
    to: '+919876543210',
    firstName: 'Asha',
    doctorName: 'Dr. Maya Sen',
    specialty: 'Ophthalmology',
    appointmentDate: '2026-12-07',
    appointmentTime: '15:00',
    tokenNumber: 4,
    estimatedWaitMinutes: 20,
  }

  assert.deepEqual(
    templateParameters(NotificationType.BOOKING_CONFIRMATION, payload),
    ['Asha', '2026-12-07', '15:00', '4'],
  )
  assert.deepEqual(
    templateParameters(NotificationType.QUEUE_READY, payload),
    ['Asha', '4'],
  )
  assert.deepEqual(
    templateParameters(NotificationType.DELAY_ALERT, payload),
    ['Asha', '4', '20'],
  )
})

test('getMetaVerifyToken reads trimmed META_VERIFY_TOKEN without requiring outbound settings', () => {
  assert.equal(getMetaVerifyToken({}), null)
  assert.equal(getMetaVerifyToken({ META_VERIFY_TOKEN: '  verify-token-123  ' }), 'verify-token-123')
})

test('uniqueWhatsAppListTitles keeps row titles <= 24 chars and deduplicated for Meta interactive lists', () => {
  const titles = uniqueWhatsAppListTitles([
    'Dr. Subrahmanya Venkateswara Rao',
    'Dr. Subrahmanya Venkateswara Prasad',
    'Dr. Subrahmanya Venkateswara Nair',
  ])

  assert.equal(titles.length, 3)
  assert.equal(new Set(titles).size, 3)
  assert.ok(titles.every((title) => title.length <= 24))
})

test('formatWhatsAppNotificationFallbackText includes OP token number and status', () => {
  const text = formatWhatsAppNotificationFallbackText(NotificationType.BOOKING_CONFIRMATION, {
    to: '+919182030946',
    firstName: 'Bobby',
    doctorName: 'Dr. Demo Doctor Two',
    specialty: 'Dermatology',
    appointmentDate: '2026-12-08',
    appointmentTime: '09:00',
    tokenNumber: 1,
  })
  assert.match(text, /Status: CONFIRMED/)
  assert.match(text, /OP Token Number: #1/)
  assert.match(text, /9:00 AM/)
})

test('admin approval of pending WhatsApp booking sends confirmation and OP token number to sender and patient mobile', async () => {
  const prevEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  process.env.JWT_SECRET ??= 'test-only-secret-with-more-than-thirty-two-bytes'
  process.env.META_ACCESS_TOKEN = 'test-access-token'
  process.env.META_PHONE_NUMBER_ID = '1515757541601430'
  process.env.META_GRAPH_API_VERSION = 'v27.0'
  process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
  process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
  process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

  const appointmentId = '11111111-1111-4111-8111-111111111111'
  const doctorId = '22222222-2222-4222-8222-222222222222'
  const patientId = '33333333-3333-4333-8333-333333333333'
  const specialtyId = '44444444-4444-4444-8444-444444444444'
  const adminToken = jwt.sign(
    { role: 'ADMIN' },
    process.env.JWT_SECRET,
    { subject: '7c7cfdfb-100f-45bf-b642-35b21ade30b1', issuer: 'clinic-api', audience: 'clinic-web' },
  )

  const appointmentRecord = {
    id: appointmentId,
    patientId,
    doctorId,
    specialtyId,
    appointmentDate: new Date('2026-12-08T00:00:00.000Z'),
    startTime: new Date('2026-12-08T03:30:00.000Z'),
    endTime: new Date('2026-12-08T03:45:00.000Z'),
    status: 'PENDING',
    tokenNumber: 3,
    patientAge: 22,
    patientMobile: '+918192030946',
    healthIssue: 'Skin check',
    estimatedStartTime: null,
    patient: { id: patientId, firstName: 'Bobby', lastName: 'Patient' },
    doctor: { id: doctorId, user: { firstName: 'Demo', lastName: 'Doctor' } },
    specialty: { id: specialtyId, name: 'Dermatology' },
  }

  const prisma = {
    appointment: {
      findUnique: async ({ where }) => (where.id === appointmentId ? appointmentRecord : null),
      update: async ({ data }) => {
        appointmentRecord.status = data.status
        return { ...appointmentRecord }
      },
    },
    user: {
      findUnique: async () => ({ phone: '+918192030946', whatsappConsent: true }),
    },
    whatsAppBookingSession: {
      findFirst: async () => ({ phone: '+919182030946' }),
    },
    notificationOutbox: {
      createMany: async () => ({ count: 1 }),
    },
    $queryRaw: async () => [{ id: doctorId }],
    $transaction: async (callback) => callback(prisma),
  }

  const originalFetch = globalThis.fetch
  const metaPayloads = []
  const server = createApp(prisma).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()

  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://graph.facebook.com/')) {
        metaPayloads.push(JSON.parse(init.body))
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.approved' }] }), { status: 200 })
      }
      return originalFetch(url, init)
    }

    const res = await originalFetch(`http://127.0.0.1:${port}/api/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `clinic_session=${adminToken}`,
      },
      body: JSON.stringify({ status: 'CONFIRMED' }),
    })

    assert.equal(res.status, 200)
    const { appointment } = await res.json()
    assert.equal(appointment.status, 'CONFIRMED')
    assert.equal(metaPayloads.length, 2)
    assert.deepEqual(metaPayloads.map((p) => p.to).sort(), ['+918192030946', '+919182030946'])
    assert.match(metaPayloads[0].text.body, /OP Booking Approved!/)
    assert.match(metaPayloads[0].text.body, /Status: CONFIRMED/)
    assert.match(metaPayloads[0].text.body, /OP Token Number: #3/)
  } finally {
    globalThis.fetch = originalFetch
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
