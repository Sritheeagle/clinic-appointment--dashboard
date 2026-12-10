import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import jwt from 'jsonwebtoken'
import { test } from 'node:test'
import { createApp } from './app.ts'
import { NotificationType } from './generated/prisma/client.js'
import { scanUpcomingAppointmentReminders, runWithConcurrency } from './notifications/worker.ts'
import { CircuitBreaker, CircuitOpenError, withExponentialBackoff } from './resilience.ts'
import { sanitizePlainText, verifyHmacSha256Signature } from './security.ts'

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

test('CircuitBreaker opens after threshold failures and exponential backoff retries transient errors', async () => {
  const breaker = new CircuitBreaker({ name: 'test-upstream', failureThreshold: 2, resetTimeoutMs: 5_000 })

  await assert.rejects(
    () => breaker.execute(async () => { throw new Error('HTTP 503') }),
    /HTTP 503/,
  )
  await assert.rejects(
    () => breaker.execute(async () => { throw new Error('HTTP 503') }),
    /HTTP 503/,
  )
  assert.equal(breaker.getSnapshot().state, 'OPEN')

  await assert.rejects(
    () => breaker.execute(async () => 'should not execute'),
    CircuitOpenError,
  )

  let attempts = 0
  const recovered = await withExponentialBackoff(async () => {
    attempts += 1
    if (attempts < 2) throw new Error('HTTP 502 transient')
    return 'ok'
  }, { maxRetries: 2, baseDelayMs: 5 })
  assert.equal(recovered, 'ok')
  assert.equal(attempts, 2)
})

test('sanitizePlainText strips HTML/control chars and Meta HMAC SHA-256 validates webhook signatures', async () => {
  assert.equal(sanitizePlainText('  <script>alert(1)</script>Fever & cough\u0000  '), 'alert(1) Fever & cough')

  const payload = JSON.stringify({ entry: [] })
  const secret = 'test-meta-secret-123'
  const sig = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`

  assert.equal(verifyHmacSha256Signature(payload, secret, sig, 'sha256='), true)
  assert.equal(verifyHmacSha256Signature(payload, secret, 'sha256=badhex', 'sha256='), false)

  const prevSecret = process.env.META_APP_SECRET
  process.env.META_APP_SECRET = secret
  try {
    await withApp({}, async (baseUrl) => {
      const rejected = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=invalid' },
        body: payload,
      })
      assert.equal(rejected.status, 401)

      const accepted = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: payload,
      })
      assert.equal(accepted.status, 200)
    })
  } finally {
    if (prevSecret === undefined) delete process.env.META_APP_SECRET
    else process.env.META_APP_SECRET = prevSecret
  }
})

test('scanUpcomingAppointmentReminders queues 2-hour reminders with deduplication and bounded worker concurrency', async () => {
  const now = new Date('2026-12-08T08:00:00.000Z')
  const startInOneHour = new Date('2026-12-08T09:00:00.000Z')
  const appointmentId = '11111111-1111-4111-8111-111111111111'
  const outboxRows = []
  let updatedIds = []

  const prisma = {
    appointment: {
      findMany: async () => [{
        id: appointmentId,
        appointmentDate: new Date('2026-12-08T00:00:00.000Z'),
        startTime: startInOneHour,
        tokenNumber: 5,
        patientMobile: '+919876543210',
        patient: { firstName: 'Asha', phone: '+919876543210', whatsappConsent: true },
        dependant: null,
        doctor: { user: { firstName: 'Maya', lastName: 'Sen' } },
        specialty: { name: 'Dentistry' },
      }],
      updateMany: async ({ where }) => {
        updatedIds = where.id.in
        return { count: updatedIds.length }
      },
    },
    notificationOutbox: {
      createMany: async ({ data }) => {
        outboxRows.push(...data)
        return { count: data.length }
      },
    },
    $transaction: async (callback) => callback(prisma),
  }

  const result = await scanUpcomingAppointmentReminders(prisma, now, 'UTC')
  assert.equal(result.scanned, 1)
  assert.equal(result.queued, 1)
  assert.equal(outboxRows[0].type, NotificationType.APPOINTMENT_REMINDER)
  assert.equal(outboxRows[0].dedupeKey, `reminder:${appointmentId}`)
  assert.deepEqual(updatedIds, [appointmentId])

  let inFlight = 0
  let maxObserved = 0
  await runWithConcurrency([1, 2, 3, 4, 5], 2, async () => {
    inFlight += 1
    maxObserved = Math.max(maxObserved, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 10))
    inFlight -= 1
  })
  assert.ok(maxObserved <= 2)
})

test('Payment gateway supports idempotent initiation, HMAC webhook confirmation, and failure retry without losing slot', async () => {
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf'
  const appointmentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  const payments = []
  const outbox = []
  const appointmentRecord = {
    id: appointmentId,
    patientId,
    doctorId: 'c8cc692b-553b-44e1-b731-6e25b4bde0a8',
    specialtyId: '00000000-0000-4000-8000-000000000003',
    appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
    startTime: new Date('2026-12-09T09:00:00.000Z'),
    status: 'PENDING',
    tokenNumber: 3,
    consultationFeePaise: 50_000,
    paymentStatus: null,
    patientMobile: '+919876543210',
    patient: { firstName: 'Asha', lastName: 'Rao', phone: '+919876543210', email: 'asha@example.invalid', whatsappConsent: true },
    dependant: null,
    doctor: { user: { firstName: 'Maya', lastName: 'Sen' } },
    specialty: { name: 'Dentistry' },
  }

  const prisma = {
    appointment: {
      findUnique: async ({ where }) => (where.id === appointmentId ? { ...appointmentRecord } : null),
      update: async ({ data }) => {
        Object.assign(appointmentRecord, data)
        return { ...appointmentRecord }
      },
    },
    payment: {
      findUnique: async ({ where }) => payments.find((p) => (
        (where.id && p.id === where.id)
        || (where.idempotencyKey && p.idempotencyKey === where.idempotencyKey)
        || (where.providerOrderId && p.providerOrderId === where.providerOrderId)
        || (where.providerPaymentId && p.providerPaymentId === where.providerPaymentId)
      )) ?? null,
      findFirst: async ({ where }) => payments.find((p) => (
        p.appointmentId === where.appointmentId
        && (!where.status?.in || where.status.in.includes(p.status))
      )) ?? null,
      findMany: async () => payments,
      create: async ({ data }) => {
        const created = {
          id: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${payments.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          providerPaymentId: null,
          failureReason: null,
          lastReconciledAt: null,
          ...data,
        }
        payments.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = payments.find((p) => p.id === where.id)
        Object.assign(found, data)
        return found
      },
    },
    notificationOutbox: {
      createMany: async ({ data }) => {
        outbox.push(...data)
        return { count: data.length }
      },
    },
    $transaction: async (callback) => callback(prisma),
  }

  const patientToken = jwt.sign(
    { role: 'PATIENT' },
    process.env.JWT_SECRET,
    { subject: patientId, issuer: 'clinic-api', audience: 'clinic-web' },
  )

  const prevEnv = {
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_test_webhook_secret'
  process.env.META_ACCESS_TOKEN = 'test-token'
  process.env.META_PHONE_NUMBER_ID = '1515757541601430'
  process.env.META_GRAPH_API_VERSION = 'v27.0'
  process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
  process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
  process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

  try {
    await withApp(prisma, async (baseUrl) => {
      // 1. Initiate payment with idempotencyKey
      const firstInit = await fetch(`${baseUrl}/api/payments/initiate`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ appointmentId, idempotencyKey: 'idem_key_001' }),
      })
      assert.equal(firstInit.status, 201)
      const firstPayload = await firstInit.json()
      assert.equal(firstPayload.reused, false)
      assert.equal(firstPayload.payment.upiIntentUrl, '')
      assert.match(firstPayload.payment.paymentLinkUrl, /\/pay\//)

      // 2. Duplicate retry returns exact same payment idempotently
      const dupInit = await fetch(`${baseUrl}/api/payments/initiate`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ appointmentId, idempotencyKey: 'idem_key_001' }),
      })
      assert.equal(dupInit.status, 200)
      const dupPayload = await dupInit.json()
      assert.equal(dupPayload.reused, true)
      assert.equal(dupPayload.payment.id, firstPayload.payment.id)

      // 3. Payment failure keeps appointment PENDING (never loses slot)
      const failEvent = JSON.stringify({
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              order_id: firstPayload.payment.providerOrderId,
              error_description: 'UPI collect timed out',
            },
          },
        },
      })
      const failSig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(failEvent).digest('hex')
      const failRes = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': failSig },
        body: failEvent,
      })
      assert.equal(failRes.status, 200)
      assert.equal(appointmentRecord.status, 'PENDING')
      assert.equal(appointmentRecord.paymentStatus, 'FAILED')

      // 4. Signed success webhook confirms appointment and deduplicates replay
      const successEvent = JSON.stringify({
        event: 'payment_link.paid',
        payload: {
          payment_link: { entity: { id: firstPayload.payment.providerOrderId, reference_id: appointmentId } },
          payment: { entity: { id: 'pay_rzp_123456', order_id: firstPayload.payment.providerOrderId } },
        },
      })
      const successSig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(successEvent).digest('hex')
      const paidRes = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': successSig },
        body: successEvent,
      })
      assert.equal(paidRes.status, 200)
      assert.equal((await paidRes.json()).status, 'confirmed')
      assert.equal(appointmentRecord.status, 'CONFIRMED')
      assert.equal(appointmentRecord.paymentStatus, 'CAPTURED')
      assert.equal(outbox.length, 1)

      const replayRes = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': successSig },
        body: successEvent,
      })
      assert.equal((await replayRes.json()).status, 'idempotent_duplicate')
    })
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Staff/Admin can verify OP payment in-clinic, promote PENDING appointment, and block non-staff verification', async () => {
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1bbb'
  const adminId = 'aaaaaaaa-1111-4111-8111-111111111111'
  const appointmentId = 'bbbbbbbb-2222-4222-8222-222222222222'
  const payments = []
  const outbox = []
  const appointmentRecord = {
    id: appointmentId,
    patientId,
    doctorId: 'c8cc692b-553b-44e1-b731-6e25b4bde0a8',
    specialtyId: '00000000-0000-4000-8000-000000000003',
    appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
    startTime: new Date('2026-12-09T09:00:00.000Z'),
    status: 'PENDING',
    tokenNumber: 9,
    consultationFeePaise: 50_000,
    paymentStatus: 'PENDING',
    patientMobile: '+919876543210',
    patient: { firstName: 'Vikram', lastName: 'Rao', phone: '+919876543210', email: 'vikram@example.invalid', whatsappConsent: true },
    dependant: null,
    doctor: { user: { firstName: 'Maya', lastName: 'Sen' } },
    specialty: { name: 'Dentistry' },
  }

  const prisma = {
    appointment: {
      findUnique: async ({ where }) => (where.id === appointmentId ? { ...appointmentRecord } : null),
      update: async ({ data }) => {
        Object.assign(appointmentRecord, data)
        return { ...appointmentRecord }
      },
    },
    payment: {
      findUnique: async ({ where }) => payments.find((p) => p.id === where.id || p.providerPaymentId === where.providerPaymentId) ?? null,
      findFirst: async ({ where }) => payments.find((p) => p.appointmentId === where.appointmentId) ?? null,
      create: async ({ data }) => {
        const created = { id: `cccccccc-3333-4333-8333-33333333333${payments.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data }
        payments.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = payments.find((p) => p.id === where.id)
        Object.assign(found, data)
        return found
      },
    },
    notificationOutbox: {
      createMany: async ({ data }) => {
        outbox.push(...data)
        return { count: data.length }
      },
    },
    $transaction: async (callback) => callback(prisma),
  }

  const patientToken = jwt.sign({ role: 'PATIENT' }, process.env.JWT_SECRET, { subject: patientId, issuer: 'clinic-api', audience: 'clinic-web' })
  const adminToken = jwt.sign({ role: 'ADMIN' }, process.env.JWT_SECRET, { subject: adminId, issuer: 'clinic-api', audience: 'clinic-web' })

  const prevEnv = {
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  process.env.META_ACCESS_TOKEN = 'test-token'
  process.env.META_PHONE_NUMBER_ID = '1515757541601430'
  process.env.META_GRAPH_API_VERSION = 'v27.0'
  process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
  process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
  process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

  try {
    await withApp(prisma, async (baseUrl) => {
      const patientAttempt = await fetch(`${baseUrl}/api/payments/appointment/${appointmentId}/verify`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      assert.equal(patientAttempt.status, 403)

      const adminVerify = await fetch(`${baseUrl}/api/payments/appointment/${appointmentId}/verify`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerReference: 'UPI-UTR-998877' }),
      })
      assert.equal(adminVerify.status, 200)
      const verifyPayload = await adminVerify.json()
      assert.equal(verifyPayload.status, 'CAPTURED')
      assert.equal(verifyPayload.payment.provider, 'CLINIC_DESK')
      assert.equal(verifyPayload.payment.providerPaymentId, 'UPI-UTR-998877')
      assert.equal(appointmentRecord.status, 'CONFIRMED')
      assert.equal(appointmentRecord.paymentStatus, 'CAPTURED')
      assert.equal(outbox.length, 1)
    })
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Default checkout removes hardcoded merchant UPI VPA and routes via Carepoint Clinic Razorpay checkout', async () => {
  const { buildUpiIntentLink, getClinicUpiPayeeName, getClinicUpiVpa, getConsultationFeePaise } = await import('./payments.ts')
  assert.equal(getClinicUpiVpa({}), '')
  assert.equal(getClinicUpiVpa({ CLINIC_UPI_VPA: 'clinic@upi' }), 'clinic@upi')
  assert.equal(getClinicUpiPayeeName({}), 'Carepoint Clinic')
  assert.equal(getConsultationFeePaise(false, {}), 200)
  assert.equal(getConsultationFeePaise(true, {}), 500)

  const defaultIntent = buildUpiIntentLink({
    amountPaise: getConsultationFeePaise(false, {}),
    reference: 'oppay_normal_1',
    patientName: 'Ravi Kumar',
    tokenNumber: 1,
  })
  assert.equal(defaultIntent, '')
})

test('Production payment webhook fails closed without secret and paid hook generates OP confirmation & WhatsApp receipt', async () => {
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1ccc'
  const appointmentId = 'cccccccc-1111-4111-8111-111111111111'
  const payments = [{
    id: 'dddddddd-1111-4111-8111-111111111111',
    appointmentId,
    userId: patientId,
    provider: 'RAZORPAY',
    idempotencyKey: `oppay_${appointmentId}`,
    providerOrderId: 'plink_stage_001',
    providerPaymentId: null,
    amountPaise: 200,
    currency: 'INR',
    status: 'PENDING',
    createdAt: new Date(),
    updatedAt: new Date(),
  }]
  const outbox = []
  const whatsappPayloads = []
  const appointmentRecord = {
    id: appointmentId,
    patientId,
    doctorId: 'c8cc692b-553b-44e1-b731-6e25b4bde0a8',
    specialtyId: '00000000-0000-4000-8000-000000000003',
    appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
    startTime: new Date('2026-12-09T09:00:00.000Z'),
    status: 'PENDING',
    tokenNumber: 12,
    consultationFeePaise: 200,
    paymentStatus: 'PENDING',
    patientMobile: '+919876543210',
    patient: { firstName: 'Sita', lastName: 'Devi', phone: '+919876543210', email: 'sita@example.invalid', whatsappConsent: true },
    dependant: null,
    doctor: { user: { firstName: 'Maya', lastName: 'Sen' } },
    specialty: { name: 'Dentistry' },
  }

  const prisma = {
    appointment: {
      findUnique: async ({ where }) => (where.id === appointmentId ? { ...appointmentRecord } : null),
      update: async ({ data }) => {
        Object.assign(appointmentRecord, data)
        return { ...appointmentRecord }
      },
    },
    payment: {
      findUnique: async ({ where }) => payments.find((p) => (
        (where.id && p.id === where.id)
        || (where.providerOrderId && p.providerOrderId === where.providerOrderId)
        || (where.providerPaymentId && p.providerPaymentId === where.providerPaymentId)
      )) ?? null,
      update: async ({ where, data }) => {
        const found = payments.find((p) => p.id === where.id)
        Object.assign(found, data)
        return found
      },
    },
    notificationOutbox: {
      createMany: async ({ data }) => {
        outbox.push(...data)
        return { count: data.length }
      },
    },
    $transaction: async (callback) => callback(prisma),
  }

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  const origFetch = globalThis.fetch

  try {
    process.env.NODE_ENV = 'production'
    delete process.env.RAZORPAY_WEBHOOK_SECRET
    delete process.env.RAZORPAY_KEY_SECRET

    await withApp(prisma, async (baseUrl) => {
      const blockedNoSecret = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'payment_link.paid' }),
      })
      assert.equal(blockedNoSecret.status, 503)

      process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_prod_wh_secret_123'
      process.env.META_ACCESS_TOKEN = 'test-token'
      process.env.META_PHONE_NUMBER_ID = '1515757541601430'
      process.env.META_GRAPH_API_VERSION = 'v27.0'
      process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
      process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
      process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

      globalThis.fetch = async (url, init) => {
        if (String(url).includes('graph.facebook.com')) {
          whatsappPayloads.push(JSON.parse(String(init.body)))
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.receipt.1' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return origFetch(url, init)
      }

      const paidEvent = JSON.stringify({
        event: 'payment_link.paid',
        payload: {
          payment_link: { entity: { id: 'plink_stage_001', reference_id: appointmentId } },
          payment: { entity: { id: 'pay_live_receipt_777', order_id: 'plink_stage_001' } },
        },
      })
      const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(paidEvent).digest('hex')
      const hookRes = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sig },
        body: paidEvent,
      })
      assert.equal(hookRes.status, 200)
      assert.equal((await hookRes.json()).status, 'confirmed')
      assert.equal(appointmentRecord.status, 'CONFIRMED')
      assert.equal(appointmentRecord.paymentStatus, 'CAPTURED')
      assert.equal(payments[0].providerPaymentId, 'pay_live_receipt_777')
      assert.ok(payments[0].lastReconciledAt instanceof Date)
      assert.equal(outbox.length, 1)
      assert.equal(whatsappPayloads.length, 1)
      assert.match(whatsappPayloads[0].text.body, /Payment Receipt/)
      assert.match(whatsappPayloads[0].text.body, /OP Token Number: #12/)
      assert.match(whatsappPayloads[0].text.body, /Amount Paid: INR 2\.00/)
      assert.match(whatsappPayloads[0].text.body, /Payment Ref: pay_live_receipt_777/)
    })
  } finally {
    globalThis.fetch = origFetch
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('verifyPaymentsSchemaAndForeignKeys confirms required columns and foreign keys and reports failures clearly', async () => {
  const { verifyPaymentsSchemaAndForeignKeys } = await import('./db-verify.ts')

  const healthyPrisma = {
    $queryRaw: async (strings) => {
      const sql = strings.join(' ')
      if (sql.includes('information_schema.columns')) {
        return [
          { column_name: 'id' },
          { column_name: 'transaction_id' },
          { column_name: 'user_id' },
          { column_name: 'appointment_id' },
          { column_name: 'provider' },
          { column_name: 'idempotency_key' },
          { column_name: 'provider_order_id' },
          { column_name: 'provider_payment_id' },
          { column_name: 'amount_paise' },
          { column_name: 'currency' },
          { column_name: 'payment_method' },
          { column_name: 'status' },
          { column_name: 'paid_at' },
          { column_name: 'verified_source' },
          { column_name: 'whatsapp_receipt_sent_at' },
          { column_name: 'last_reconciled_at' },
          { column_name: 'created_at' },
          { column_name: 'updated_at' },
        ]
      }
      return [
        {
          constraint_name: 'clinic_payments_appointment_id_fkey',
          column_name: 'appointment_id',
          foreign_table_name: 'clinic_appointments',
          foreign_column_name: 'id',
        },
        {
          constraint_name: 'clinic_payments_user_id_fkey',
          column_name: 'user_id',
          foreign_table_name: 'clinic_users',
          foreign_column_name: 'id',
        },
      ]
    },
  }

  const okReport = await verifyPaymentsSchemaAndForeignKeys(healthyPrisma)
  assert.equal(okReport.ok, true)
  assert.deepEqual(okReport.missingColumns, [])
  assert.equal(okReport.foreignKeys.every((fk) => fk.verified), true)

  const brokenPrisma = {
    $queryRaw: async (strings) => {
      const sql = strings.join(' ')
      if (sql.includes('information_schema.columns')) {
        return [{ column_name: 'id' }, { column_name: 'status' }]
      }
      return []
    },
  }

  const failReport = await verifyPaymentsSchemaAndForeignKeys(brokenPrisma)
  assert.equal(failReport.ok, false)
  assert.ok(failReport.missingColumns.includes('transaction_id'))
  assert.ok(failReport.missingColumns.includes('payment_method'))
  assert.ok(failReport.errors.some((e) => e.includes('clinic_payments.appointment_id -> clinic_appointments.id')))
  assert.ok(failReport.errors.some((e) => e.includes('clinic_payments.user_id -> clinic_users.id')))
})

test('Direct UPI UTR confirmation auto-captures payment, auto-approves OP, rejects short/duplicate UTR, and Razorpay verify checks HMAC', async () => {
  const patientId = '98cbf21d-856c-4c48-b65c-3fcf4bca1ddd'
  const appointmentId = 'eeeeeeee-1111-4111-8111-111111111111'
  const otherPaymentId = 'ffffffff-2222-4222-8222-222222222222'
  const payments = [
    {
      id: 'eeeeeeee-2222-4222-8222-222222222221',
      appointmentId,
      userId: patientId,
      transactionId: 'order_demo_111',
      provider: 'DEMO_UPI',
      paymentMethod: 'UPI',
      idempotencyKey: `oppay_${appointmentId}`,
      providerOrderId: 'order_demo_111',
      providerPaymentId: null,
      amountPaise: 200,
      currency: 'INR',
      status: 'PENDING',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: otherPaymentId,
      appointmentId: 'eeeeeeee-3333-4333-8333-333333333333',
      userId: '98cbf21d-856c-4c48-b65c-3fcf4bca1eee',
      transactionId: '412345000001',
      provider: 'DEMO_UPI',
      paymentMethod: 'UPI',
      idempotencyKey: 'oppay_other',
      providerOrderId: 'order_demo_other',
      providerPaymentId: '412345000001',
      amountPaise: 200,
      currency: 'INR',
      status: 'CAPTURED',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]
  const outbox = []
  const appointmentRecord = {
    id: appointmentId,
    patientId,
    doctorId: 'c8cc692b-553b-44e1-b731-6e25b4bde0a8',
    specialtyId: '00000000-0000-4000-8000-000000000003',
    appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
    startTime: new Date('2026-12-09T09:00:00.000Z'),
    status: 'PENDING',
    tokenNumber: 15,
    consultationFeePaise: 200,
    paymentStatus: 'PENDING',
    patientMobile: '+919876543210',
    patient: { firstName: 'Ramesh', lastName: 'K', phone: '+919876543210', email: 'ramesh@example.invalid', whatsappConsent: true },
    dependant: null,
    doctor: { user: { firstName: 'Maya', lastName: 'Sen' } },
    specialty: { name: 'Dentistry' },
  }

  const prisma = {
    appointment: {
      findUnique: async ({ where }) => (where.id === appointmentId ? { ...appointmentRecord } : null),
      update: async ({ data }) => {
        Object.assign(appointmentRecord, data)
        return { ...appointmentRecord }
      },
    },
    payment: {
      findUnique: async ({ where }) => payments.find((p) => (
        (where.id && p.id === where.id)
        || (where.providerOrderId && p.providerOrderId === where.providerOrderId)
        || (where.providerPaymentId && p.providerPaymentId === where.providerPaymentId)
      )) ?? null,
      findFirst: async ({ where }) => payments.find((p) => (
        (!where.appointmentId || p.appointmentId === where.appointmentId)
        && (!where.id?.not || p.id !== where.id.not)
        && (!where.OR || where.OR.some((clause) => (
          (clause.transactionId && p.transactionId === clause.transactionId)
          || (clause.providerPaymentId && p.providerPaymentId === clause.providerPaymentId)
        )))
      )) ?? null,
      update: async ({ where, data }) => {
        const found = payments.find((p) => p.id === where.id)
        Object.assign(found, data)
        return found
      },
    },
    notificationOutbox: {
      createMany: async ({ data }) => {
        outbox.push(...data)
        return { count: data.length }
      },
    },
    $transaction: async (callback) => callback(prisma),
  }

  const patientToken = jwt.sign({ role: 'PATIENT' }, process.env.JWT_SECRET, { subject: patientId, issuer: 'clinic-api', audience: 'clinic-web' })
  const prevEnv = {
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  process.env.META_ACCESS_TOKEN = 'test-token'
  process.env.META_PHONE_NUMBER_ID = '1515757541601430'
  process.env.META_GRAPH_API_VERSION = 'v27.0'
  process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
  process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
  process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

  try {
    await withApp(prisma, async (baseUrl) => {
      // Short invalid UTR rejected
      const shortRes = await fetch(`${baseUrl}/api/payments/confirm-upi`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: payments[0].id, utr: '12345' }),
      })
      assert.equal(shortRes.status, 400)

      // Duplicate UTR rejected
      const dupRes = await fetch(`${baseUrl}/api/payments/confirm-upi`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: payments[0].id, utr: '412345000001' }),
      })
      assert.equal(dupRes.status, 409)

      // Valid 12-digit UTR captures payment and auto-confirms OP without Admin intervention
      const confirmRes = await fetch(`${baseUrl}/api/payments/confirm-upi`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId: payments[0].id, appointmentId, utr: '498765432109' }),
      })
      assert.equal(confirmRes.status, 200)
      const confirmJson = await confirmRes.json()
      assert.equal(confirmJson.status, 'CAPTURED')
      assert.equal(confirmJson.verifiedAutomatic, true)
      assert.equal(confirmJson.payment.transactionId, '498765432109')
      assert.equal(confirmJson.payment.providerPaymentId, '498765432109')
      assert.equal(confirmJson.payment.paymentMethod, 'UPI')
      assert.equal(appointmentRecord.status, 'CONFIRMED')
      assert.equal(appointmentRecord.paymentStatus, 'CAPTURED')
      assert.equal(outbox.length, 1)

      // Razorpay Checkout HMAC verify endpoint checks signature when keys are configured
      process.env.RAZORPAY_KEY_ID = 'rzp_test_key'
      process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_verify'
      payments.push({
        id: 'ffffffff-3333-4333-8333-333333333334',
        appointmentId,
        userId: patientId,
        provider: 'RAZORPAY',
        idempotencyKey: 'oppay_rzp_checkout',
        providerOrderId: 'order_rzp_999',
        providerPaymentId: null,
        amountPaise: 200,
        currency: 'INR',
        status: 'PENDING',
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      const badSigRes = await fetch(`${baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: 'order_rzp_999',
          razorpay_payment_id: 'pay_rzp_sig_1',
          razorpay_signature: '0123456789abcdef0123456789abcdef',
        }),
      })
      assert.equal(badSigRes.status, 401)

      const goodSig = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update('order_rzp_999|pay_rzp_sig_1')
        .digest('hex')
      const goodSigRes = await fetch(`${baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Cookie: `clinic_session=${patientToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: 'order_rzp_999',
          razorpay_payment_id: 'pay_rzp_sig_1',
          razorpay_signature: goodSig,
        }),
      })
      assert.equal(goodSigRes.status, 200)
      assert.equal((await goodSigRes.json()).status, 'CAPTURED')
      delete process.env.RAZORPAY_KEY_ID
      delete process.env.RAZORPAY_KEY_SECRET
    })

    // 7. Signed no-login public checkout (/api/payments/public/:id?sig=...) validates HMAC and captures UTR automatically
    const { buildPublicPaymentSignature } = await import('./payments.ts')
    const publicApptId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const publicPatientId = 'aaaaaaaa-2222-4222-8222-222222222222'
    const publicPayments = [{
      id: 'dddddddd-2222-4222-8222-222222222222',
      appointmentId: publicApptId,
      userId: publicPatientId,
      transactionId: 'order_demo_pub_1',
      provider: 'DEMO_UPI',
      paymentMethod: 'UPI',
      providerOrderId: 'order_demo_pub_1',
      providerPaymentId: null,
      amountPaise: 200,
      currency: 'INR',
      status: 'PENDING',
      createdAt: new Date(),
      updatedAt: new Date(),
    }]
    const publicApptRecord = {
      id: publicApptId,
      patientId: publicPatientId,
      tokenNumber: 7,
      appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
      startTime: new Date('2026-12-09T10:30:00.000Z'),
      status: 'PENDING',
      isEmergency: false,
      consultationFeePaise: 200,
      paymentStatus: 'PENDING',
      patientMobile: '+919876543210',
      patient: { firstName: 'B', lastName: 'Srikanth', phone: '+919876543210', email: 'wa@clinic.local', whatsappConsent: true },
      dependant: null,
      doctor: { user: { firstName: 'Priya', lastName: 'Nair' }, specialty: { name: 'Dentistry' } },
      specialty: { name: 'Dentistry' },
      payments: publicPayments,
    }
    const publicPrisma = {
      appointment: {
        findUnique: async ({ where }) => (where.id === publicApptId ? { ...publicApptRecord, payments: [...publicPayments] } : null),
        update: async ({ data }) => {
          Object.assign(publicApptRecord, data)
          return { ...publicApptRecord }
        },
      },
      payment: {
        findUnique: async ({ where }) => publicPayments.find((p) => p.id === where.id || (where.providerPaymentId && p.providerPaymentId === where.providerPaymentId)) ?? null,
        findFirst: async ({ where }) => {
          if (where?.OR) return null
          return publicPayments.find((p) => p.appointmentId === where?.appointmentId) ?? null
        },
        update: async ({ where, data }) => {
          const found = publicPayments.find((p) => p.id === where.id)
          Object.assign(found, data)
          return found
        },
      },
      notificationOutbox: { createMany: async () => ({ count: 0 }) },
      $transaction: async (cb) => cb(publicPrisma),
    }

    await withApp(publicPrisma, async (pubBaseUrl) => {
      const badPublic = await fetch(`${pubBaseUrl}/api/payments/public/${publicApptId}?sig=invalid000000000000`)
      assert.equal(badPublic.status, 401)

      const validSig = buildPublicPaymentSignature(publicApptId)
      const pubGet = await fetch(`${pubBaseUrl}/api/payments/public/${publicApptId}?sig=${validSig}`)
      assert.equal(pubGet.status, 200)
      const pubData = await pubGet.json()
      assert.equal(pubData.appointment.tokenNumber, 7)
      assert.equal(pubData.payment.upiIntentUrl, '')
      assert.equal(pubData.payment.openAmountUpiUrl, '')

      const pubConfirm = await fetch(`${pubBaseUrl}/api/payments/public/${publicApptId}/confirm-upi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sig: validSig, utr: '601234567890' }),
      })
      assert.equal(pubConfirm.status, 200)
      const pubConfirmJson = await pubConfirm.json()
      assert.equal(pubConfirmJson.status, 'CAPTURED')
      assert.equal(publicApptRecord.status, 'CONFIRMED')
      assert.equal(publicPayments[0].providerPaymentId, '601234567890')
    })

    // 8. When CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM='true', bookings stay PENDING until WhatsApp/public UTR confirms them
    const { isPaymentRequiredBeforeConfirm } = await import('./payments.ts')
    assert.equal(isPaymentRequiredBeforeConfirm({ CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM: 'true', NODE_ENV: 'development' }), true)
    assert.equal(isPaymentRequiredBeforeConfirm({ NODE_ENV: 'production' }), true)
    assert.equal(isPaymentRequiredBeforeConfirm({ CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM: 'false', NODE_ENV: 'production' }), false)

    const prevSkipWorkflow = process.env.SKIP_WORKFLOW_TEST
    process.env.SKIP_WORKFLOW_TEST = '1'
    const { createStatefulClinicPrisma } = await import('./doctor-patient-workflow.test.js')
    if (prevSkipWorkflow === undefined) delete process.env.SKIP_WORKFLOW_TEST
    else process.env.SKIP_WORKFLOW_TEST = prevSkipWorkflow
    const waFlowPrisma = createStatefulClinicPrisma()
    const waSenderPhone = '+919988776655'
    const waPatientMobile = '+919110573199'
    const waUser = await waFlowPrisma.user.create({
      data: {
        email: 'harsha.wa@clinic.local',
        passwordHash: 'hash',
        firstName: 'Harsha',
        lastName: 'Patient',
        phone: waPatientMobile,
        role: 'PATIENT',
        whatsappConsent: true,
      },
    })
    const waDoc = await waFlowPrisma.user.create({
      data: {
        email: 'doc.wa@clinic.local',
        passwordHash: 'hash',
        firstName: 'Priya',
        lastName: 'Nair',
        role: 'DOCTOR',
        doctorProfile: { create: { specialtyId: waFlowPrisma.specialties[0].id } },
      },
    })
    const waAppt = await waFlowPrisma.appointment.create({
      data: {
        patientId: waUser.id,
        doctorId: waDoc.doctorProfile.id,
        specialtyId: waFlowPrisma.specialties[0].id,
        appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
        startTime: new Date('2026-12-09T03:30:00.000Z'),
        endTime: new Date('2026-12-09T03:45:00.000Z'),
        status: 'PENDING',
        tokenNumber: 5,
        consultationFeePaise: 200,
        paymentStatus: 'PENDING',
        patientMobile: waPatientMobile,
      },
    })
    await waFlowPrisma.payment.create({
      data: {
        appointmentId: waAppt.id,
        userId: waUser.id,
        transactionId: 'order_demo_wa_1',
        provider: 'DEMO_UPI',
        paymentMethod: 'UPI',
        idempotencyKey: `oppay_${waAppt.id}`,
        providerOrderId: 'order_demo_wa_1',
        amountPaise: 200,
        currency: 'INR',
        status: 'PENDING',
      },
    })
    let sessionCleared = false
    waFlowPrisma.whatsAppBookingSession = {
      findUnique: async ({ where }) => (
        !sessionCleared && where.phone === waSenderPhone
          ? { phone: waSenderPhone, step: 'COMPLETED', patientMobile: waPatientMobile }
          : null
      ),
      findMany: async () => (!sessionCleared ? [{ phone: waSenderPhone }] : []),
      deleteMany: async () => {
        sessionCleared = true
        return { count: 1 }
      },
    }
    const { checkWhatsAppPaymentStatusByPhone } = await import('./payments.ts')
    const beforePayStatus = await checkWhatsAppPaymentStatusByPhone(waFlowPrisma, waSenderPhone)
    assert.equal(beforePayStatus.found, true)
    assert.equal(beforePayStatus.paid, false)
    assert.match(beforePayStatus.checkoutUrl, /\/pay\//)

    await withApp(waFlowPrisma, async (waBaseUrl) => {
      const checkUnpaidRes = await fetch(`${waBaseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: [{
            changes: [{
              value: {
                contacts: [{ profile: { name: 'Harsha' } }],
                messages: [{ from: '919988776655', id: 'wamid.chk1', timestamp: '1', type: 'text', text: { body: 'check payment' } }],
              },
            }],
          }],
        }),
      })
      assert.equal(checkUnpaidRes.status, 200)
      assert.equal((await checkUnpaidRes.json()).status, 'payment_pending')

      const submitFlexUtrRes = await fetch(`${waBaseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: [{
            changes: [{
              value: {
                contacts: [{ profile: { name: 'Harsha' } }],
                messages: [{ from: '919988776655', id: 'wamid.utr1', timestamp: '2', type: 'text', text: { body: 'Paid UTR 9012 3456 7890' } }],
              },
            }],
          }],
        }),
      })
      assert.equal(submitFlexUtrRes.status, 200)
      const submitFlexUtrJson = await submitFlexUtrRes.json()
      assert.equal(submitFlexUtrJson.status, 'utr_confirmed')
      assert.equal(submitFlexUtrJson.utr, '901234567890')
      assert.equal(waFlowPrisma.appointments[0].status, 'CONFIRMED')
      assert.equal(waFlowPrisma.appointments[0].paymentStatus, 'CAPTURED')
      assert.equal(waFlowPrisma.payments[0].transactionId, '901234567890')

      const checkPaidRes = await fetch(`${waBaseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: [{
            changes: [{
              value: {
                contacts: [{ profile: { name: 'Harsha' } }],
                messages: [{ from: '919988776655', id: 'wamid.chk2', timestamp: '3', type: 'text', text: { body: 'paid' } }],
              },
            }],
          }],
        }),
      })
      assert.equal(checkPaidRes.status, 200)
      assert.equal((await checkPaidRes.json()).status, 'payment_verified')
    })
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Razorpay Standard Checkout /api/create-order and /api/verify-payment enforce amount, auth, HMAC, and OP confirmation', async () => {
  const prevEnv = {
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
  }
  const { setRazorpayOrderCreatorForTest, buildPublicPaymentSignature } = await import('./payments.ts')
  const { createStatefulClinicPrisma } = await import('./doctor-patient-workflow.test.js')
  const prevSkip = process.env.SKIP_WORKFLOW_TEST
  process.env.SKIP_WORKFLOW_TEST = '1'
  const prisma = createStatefulClinicPrisma()
  if (prevSkip === undefined) delete process.env.SKIP_WORKFLOW_TEST
  else process.env.SKIP_WORKFLOW_TEST = prevSkip

  const pat = await prisma.user.create({
    data: {
      email: 'rzp.pat@example.com',
      passwordHash: 'hash',
      firstName: 'Kavya',
      lastName: 'Reddy',
      phone: '+919876501111',
      role: 'PATIENT',
      whatsappConsent: true,
    },
  })
  const doc = await prisma.user.create({
    data: {
      email: 'rzp.doc@example.com',
      passwordHash: 'hash',
      firstName: 'Priya',
      lastName: 'Nair',
      role: 'DOCTOR',
      doctorProfile: { create: { specialtyId: prisma.specialties[0].id } },
    },
  })
  const appt = await prisma.appointment.create({
    data: {
      patientId: pat.id,
      doctorId: doc.doctorProfile.id,
      specialtyId: prisma.specialties[0].id,
      appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
      startTime: new Date('2026-12-09T04:00:00.000Z'),
      endTime: new Date('2026-12-09T04:15:00.000Z'),
      status: 'PENDING',
      tokenNumber: 8,
      consultationFeePaise: 200,
      paymentStatus: 'PENDING',
    },
  })

  try {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_unit_key'
    process.env.RAZORPAY_KEY_SECRET = 'unit_secret_32_bytes_for_razorpay'

    await withApp(prisma, async (baseUrl) => {
      // 1. Amount < 100 paise rejected with 400
      const lowAmt = await fetch(`${baseUrl}/api/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 50, currency: 'INR', receipt: 'rcpt_low' }),
      })
      assert.equal(lowAmt.status, 400)

      // 2. Razorpay auth failure returns 401; generic API failure returns 500
      setRazorpayOrderCreatorForTest(async () => {
        const err = new Error('Authentication failed')
        err.statusCode = 401
        throw err
      })
      const authFail = await fetch(`${baseUrl}/api/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 200, currency: 'INR', receipt: 'rcpt_auth_fail' }),
      })
      assert.equal(authFail.status, 401)

      setRazorpayOrderCreatorForTest(async () => {
        throw new Error('Upstream gateway timeout')
      })
      const apiFail = await fetch(`${baseUrl}/api/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 200, currency: 'INR', receipt: 'rcpt_500' }),
      })
      assert.equal(apiFail.status, 500)

      // 3. Valid order creation with appointmentId + sig binds order_id to clinic_payments
      setRazorpayOrderCreatorForTest(async (_cfg, params) => ({
        id: 'order_test_std_808',
        amount: params.amount,
        currency: params.currency,
      }))
      const badApptAuth = await fetch(`${baseUrl}/api/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appointmentId: appt.id }),
      })
      assert.equal(badApptAuth.status, 401)

      const sig = buildPublicPaymentSignature(appt.id)
      const orderRes = await fetch(`${baseUrl}/api/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appointmentId: appt.id, sig }),
      })
      assert.equal(orderRes.status, 200)
      const orderJson = await orderRes.json()
      assert.equal(orderJson.order_id, 'order_test_std_808')
      assert.equal(orderJson.amount, 200)
      assert.equal(orderJson.currency, 'INR')
      assert.equal(orderJson.key_id, 'rzp_test_unit_key')
      assert.equal(prisma.payments[0].providerOrderId, 'order_test_std_808')
      assert.equal(prisma.payments[0].provider, 'RAZORPAY')

      // 4. Verify signature rejects missing fields (400) & mismatch (400) without marking paid
      const missingRes = await fetch(`${baseUrl}/api/verify-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ razorpay_order_id: 'order_test_std_808' }),
      })
      assert.equal(missingRes.status, 400)

      const mismatchRes = await fetch(`${baseUrl}/api/verify-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: 'order_test_std_808',
          razorpay_payment_id: 'pay_test_std_808',
          razorpay_signature: '00000000000000000000000000000000',
        }),
      })
      assert.equal(mismatchRes.status, 400)
      assert.equal(prisma.payments[0].status, 'PENDING')
      assert.equal(prisma.appointments[0].status, 'PENDING')

      // 5. Valid HMAC-SHA256 signature captures payment & confirms OP automatically
      const goodSignature = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update('order_test_std_808|pay_test_std_808')
        .digest('hex')
      const verifiedRes = await fetch(`${baseUrl}/api/verify-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: 'order_test_std_808',
          razorpay_payment_id: 'pay_test_std_808',
          razorpay_signature: goodSignature,
        }),
      })
      assert.equal(verifiedRes.status, 200)
      const verifiedJson = await verifiedRes.json()
      assert.equal(verifiedJson.verified, true)
      assert.equal(verifiedJson.status, 'CAPTURED')
      assert.equal(prisma.payments[0].status, 'CAPTURED')
      assert.equal(prisma.payments[0].providerPaymentId, 'pay_test_std_808')
      assert.equal(prisma.appointments[0].status, 'CONFIRMED')
      assert.equal(prisma.appointments[0].paymentStatus, 'CAPTURED')

      // 6. Webhook order.paid replay with payload.order.entity resolves idempotently
      process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_sec_test_321'
      const orderPaidPayload = JSON.stringify({
        event: 'order.paid',
        payload: {
          order: { entity: { id: 'order_test_std_808', notes: { appointmentId: appt.id } } },
          payment: { entity: { id: 'pay_test_std_808', order_id: 'order_test_std_808' } },
        },
      })
      const orderPaidSig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(orderPaidPayload).digest('hex')
      const orderPaidWh = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': orderPaidSig },
        body: orderPaidPayload,
      })
      assert.equal(orderPaidWh.status, 200)
      assert.equal((await orderPaidWh.json()).status, 'idempotent_duplicate')
    })
  } finally {
    setRazorpayOrderCreatorForTest(null)
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Payment retry after FAILED resets status, expires stale siblings on capture, stamps WhatsApp receipt, and passes admin audit', async () => {
  const prevEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN,
    META_PHONE_NUMBER_ID: process.env.META_PHONE_NUMBER_ID,
    META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION,
    META_TEMPLATE_BOOKING: process.env.META_TEMPLATE_BOOKING,
    META_TEMPLATE_QUEUE_READY: process.env.META_TEMPLATE_QUEUE_READY,
    META_TEMPLATE_DELAY_ALERT: process.env.META_TEMPLATE_DELAY_ALERT,
  }
  const origFetch = globalThis.fetch
  const { setRazorpayOrderCreatorForTest, buildPublicPaymentSignature } = await import('./payments.ts')
  const { metaCircuitBreaker } = await import('./resilience.ts')
  metaCircuitBreaker.reset()
  const jwt = (await import('jsonwebtoken')).default
  const { createStatefulClinicPrisma } = await import('./doctor-patient-workflow.test.js')
  const prevSkip = process.env.SKIP_WORKFLOW_TEST
  process.env.SKIP_WORKFLOW_TEST = '1'
  const prisma = createStatefulClinicPrisma()
  if (prevSkip === undefined) delete process.env.SKIP_WORKFLOW_TEST
  else process.env.SKIP_WORKFLOW_TEST = prevSkip

  const admin = await prisma.user.create({
    data: {
      email: 'admin.audit@clinic.com',
      passwordHash: 'hash',
      firstName: 'Admin',
      lastName: 'User',
      role: 'ADMIN',
      whatsappConsent: false,
    },
  })
  const pat = await prisma.user.create({
    data: {
      email: 'retry.wa@patients.carepoint.local',
      passwordHash: 'hash',
      firstName: 'KVR',
      lastName: 'Patient',
      phone: '+919110573199',
      role: 'PATIENT',
      whatsappConsent: true,
    },
  })
  const doc = await prisma.user.create({
    data: {
      email: 'doc.audit@clinic.com',
      passwordHash: 'hash',
      firstName: 'Priya',
      lastName: 'Nair',
      role: 'DOCTOR',
      doctorProfile: { create: { specialtyId: prisma.specialties[0].id } },
    },
  })
  const appt = await prisma.appointment.create({
    data: {
      patientId: pat.id,
      doctorId: doc.doctorProfile.id,
      specialtyId: prisma.specialties[0].id,
      appointmentDate: new Date('2026-12-09T00:00:00.000Z'),
      startTime: new Date('2026-12-09T05:15:00.000Z'),
      endTime: new Date('2026-12-09T05:30:00.000Z'),
      status: 'PENDING',
      tokenNumber: 9,
      consultationFeePaise: 200,
      paymentStatus: 'FAILED',
    },
  })
  const stalePayment = await prisma.payment.create({
    data: {
      appointmentId: appt.id,
      userId: pat.id,
      transactionId: 'order_pending_old',
      provider: 'RAZORPAY_PENDING',
      paymentMethod: 'RAZORPAY_PENDING',
      idempotencyKey: `oppay_${appt.id}_old`,
      providerOrderId: 'order_pending_old',
      amountPaise: 200,
      currency: 'INR',
      status: 'PENDING',
    },
  })
  stalePayment.createdAt = new Date(Date.now() - 60_000)
  const retryPayment = await prisma.payment.create({
    data: {
      appointmentId: appt.id,
      userId: pat.id,
      transactionId: 'order_failed_1',
      provider: 'RAZORPAY',
      paymentMethod: 'RAZORPAY_CHECKOUT',
      idempotencyKey: `oppay_${appt.id}_retry`,
      providerOrderId: 'order_failed_1',
      amountPaise: 200,
      currency: 'INR',
      status: 'FAILED',
      failureReason: 'Initial attempt failed',
    },
  })
  const origFindFirstPayment = prisma.payment.findFirst
  prisma.payment.findFirst = async (args) => {
    const where = args?.where ?? {}
    if (args?.orderBy?.createdAt === 'desc' && where.appointmentId) {
      const candidates = prisma.payments
        .filter((row) => (
          row.appointmentId === where.appointmentId
          && (!where.id?.not || row.id !== where.id.not)
          && (!where.status || (typeof where.status === 'string' ? row.status === where.status : where.status.in?.includes(row.status)))
        ))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      return candidates[0] ?? null
    }
    return origFindFirstPayment(args)
  }
  prisma.payment.findMany = async () => prisma.payments.map((row) => {
    const linkedAppt = prisma.appointments.find((a) => a.id === row.appointmentId)
    const linkedPat = linkedAppt ? prisma.users.find((u) => u.id === linkedAppt.patientId) : null
    return {
      ...row,
      appointment: linkedAppt
        ? {
          ...linkedAppt,
          patient: linkedPat ? { firstName: linkedPat.firstName, lastName: linkedPat.lastName, email: linkedPat.email } : null,
          notifications: prisma.outbox?.filter((n) => n.appointmentId === linkedAppt.id) ?? [],
        }
        : null,
    }
  })
  prisma.payment.updateMany = async ({ where, data }) => {
    let count = 0
    for (const row of prisma.payments) {
      const matchAppt = !where?.appointmentId || row.appointmentId === where.appointmentId
      const matchNotId = !where?.id?.not || row.id !== where.id.not
      const matchStatus = !where?.status?.in || where.status.in.includes(row.status)
      if (matchAppt && matchNotId && matchStatus) {
        Object.assign(row, data)
        count += 1
      }
    }
    return { count }
  }
  const origQueryRaw = prisma.$queryRaw
  prisma.$queryRaw = async (strings, ...values) => {
    const sql = Array.isArray(strings) ? strings.join(' ') : String(strings)
    if (sql.includes('information_schema.columns')) {
      return [
        { column_name: 'id' },
        { column_name: 'transaction_id' },
        { column_name: 'user_id' },
        { column_name: 'appointment_id' },
        { column_name: 'provider' },
        { column_name: 'idempotency_key' },
        { column_name: 'provider_order_id' },
        { column_name: 'provider_payment_id' },
        { column_name: 'amount_paise' },
        { column_name: 'currency' },
        { column_name: 'payment_method' },
        { column_name: 'status' },
        { column_name: 'paid_at' },
        { column_name: 'verified_source' },
        { column_name: 'whatsapp_receipt_sent_at' },
        { column_name: 'last_reconciled_at' },
        { column_name: 'created_at' },
        { column_name: 'updated_at' },
      ]
    }
    if (sql.includes('information_schema.table_constraints')) {
      return [
        {
          constraint_name: 'clinic_payments_appointment_id_fkey',
          column_name: 'appointment_id',
          foreign_table_name: 'clinic_appointments',
          foreign_column_name: 'id',
        },
        {
          constraint_name: 'clinic_payments_user_id_fkey',
          column_name: 'user_id',
          foreign_table_name: 'clinic_users',
          foreign_column_name: 'id',
        },
      ]
    }
    if (sql.includes('_prisma_migrations')) {
      return [{ migration_name: '20261208230000_payment_schema_integrity_and_sync', finished_at: new Date() }]
    }
    return origQueryRaw ? origQueryRaw(strings, ...values) : []
  }

  const sentMessages = []
  try {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_retry_key'
    process.env.RAZORPAY_KEY_SECRET = 'retry_secret_32_bytes_for_razorpay'
    process.env.META_ACCESS_TOKEN = 'test-meta-token'
    process.env.META_PHONE_NUMBER_ID = '1559643890556952'
    process.env.META_GRAPH_API_VERSION = 'v25.0'
    process.env.META_TEMPLATE_BOOKING = 'carepoint_booking_confirmed'
    process.env.META_TEMPLATE_QUEUE_READY = 'carepoint_queue_ready'
    process.env.META_TEMPLATE_DELAY_ALERT = 'carepoint_delay_alert'

    setRazorpayOrderCreatorForTest(async (_cfg, params) => ({
      id: 'order_retry_live_909',
      amount: params.amount,
      currency: params.currency,
    }))
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('graph.facebook.com')) {
        sentMessages.push(JSON.parse(String(init.body)))
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.retry.1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return origFetch(url, init)
    }

    await withApp(prisma, async (baseUrl) => {
      const sig = buildPublicPaymentSignature(appt.id)
      const orderRes = await fetch(`${baseUrl}/api/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appointmentId: appt.id, sig }),
      })
      assert.equal(orderRes.status, 200)
      assert.equal(retryPayment.status, 'PENDING')
      assert.equal(prisma.appointments[0].paymentStatus, 'PENDING')

      const goodSig = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update('order_retry_live_909|pay_retry_live_909')
        .digest('hex')
      const verifyRes = await fetch(`${baseUrl}/api/verify-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appointmentId: appt.id,
          razorpay_order_id: 'order_retry_live_909',
          razorpay_payment_id: 'pay_retry_live_909',
          razorpay_signature: goodSig,
        }),
      })
      assert.equal(verifyRes.status, 200)
      const verifyJson = await verifyRes.json()
      assert.equal(verifyJson.whatsappReceiptSent, true)
      assert.equal(retryPayment.status, 'CAPTURED')
      assert.equal(retryPayment.verifiedSource, 'RAZORPAY_CHECKOUT')
      assert.ok(retryPayment.paidAt)
      assert.ok(retryPayment.whatsappReceiptSentAt)
      assert.equal(stalePayment.status, 'EXPIRED')
      assert.equal(prisma.appointments[0].status, 'CONFIRMED')
      assert.equal(prisma.appointments[0].paymentStatus, 'CAPTURED')
      assert.ok(sentMessages.some((msg) => msg.text?.body?.includes('PAID & OP CONFIRMED') && msg.text?.body?.includes('Token Number: #9')))

      const adminToken = jwt.sign(
        { role: 'ADMIN' },
        process.env.JWT_SECRET,
        { subject: admin.id, issuer: 'clinic-api', audience: 'clinic-web' },
      )
      const auditRes = await fetch(`${baseUrl}/api/admin/payments/audit`, {
        headers: { Cookie: `clinic_session=${adminToken}` },
      })
      assert.equal(auditRes.status, 200)
      const auditJson = await auditRes.json()
      assert.equal(auditJson.schema.ok, true)
      assert.equal(auditJson.totals.syncMismatches, 0)
      assert.equal(auditJson.totals.duplicateCapturedCount, 0)
      assert.equal(auditJson.totals.legacyUpiIntentCount, 0)
    })
  } finally {
    globalThis.fetch = origFetch
    setRazorpayOrderCreatorForTest(null)
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Public payment link safely falls back to working Vercel host until custom domain healthz passes', async () => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
  }
  const origFetch = globalThis.fetch
  const {
    buildPublicCheckoutUrl,
    probeCustomCheckoutDomain,
    setVerifiedCustomDomainForTest,
  } = await import('./payments.ts')

  try {
    process.env.NODE_ENV = 'production'
    process.env.APP_PUBLIC_URL = 'https://clinic.srivoratech.in'
    setVerifiedCustomDomainForTest(null)

    globalThis.fetch = async () => new Response('Cloudflare Error 1000', { status: 403 })
    const failedProbe = await probeCustomCheckoutDomain('https://clinic.srivoratech.in')
    assert.equal(failedProbe, false)
    assert.match(
      buildPublicCheckoutUrl('11111111-1111-4111-8111-111111111111'),
      /^https:\/\/clinic-appointment-dashboard-sable\.vercel\.app\/pay\/11111111-1111-4111-8111-111111111111\?sig=/,
    )

    globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    const okProbe = await probeCustomCheckoutDomain('https://clinic.srivoratech.in')
    assert.equal(okProbe, true)
    assert.match(
      buildPublicCheckoutUrl('11111111-1111-4111-8111-111111111111'),
      /^https:\/\/clinic\.srivoratech\.in\/pay\/11111111-1111-4111-8111-111111111111\?sig=/,
    )
  } finally {
    globalThis.fetch = origFetch
    setVerifiedCustomDomainForTest(null)
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('reconcilePendingPayments skips order_pending placeholders without tripping payment-gateway circuit breaker', async () => {
  const prevEnv = {
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
  }
  const { reconcilePendingPayments } = await import('./payments.ts')
  const { paymentCircuitBreaker } = await import('./resilience.ts')
  paymentCircuitBreaker.reset()
  process.env.RAZORPAY_KEY_ID = 'rzp_test_reconcile_key'
  process.env.RAZORPAY_KEY_SECRET = 'reconcile_secret_32_bytes_for_rzp'

  let updateCalled = false
  const prisma = {
    payment: {
      findMany: async () => [
        {
          id: '11111111-1111-4111-8111-111111111111',
          appointmentId: '22222222-2222-4222-8222-222222222222',
          provider: 'RAZORPAY',
          providerOrderId: 'order_pending_abcdef123456',
          status: 'PENDING',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          appointmentId: '44444444-4444-4444-8444-444444444444',
          provider: 'RAZORPAY',
          providerOrderId: 'desk_ord_123456',
          status: 'PENDING',
        },
      ],
      update: async () => {
        updateCalled = true
      },
    },
  }

  try {
    const result = await reconcilePendingPayments(prisma)
    assert.deepEqual(result, { checked: 0, captured: 0, failed: 0 })
    assert.equal(updateCalled, false)
    assert.equal(paymentCircuitBreaker.getSnapshot().state, 'CLOSED')
    assert.equal(paymentCircuitBreaker.getSnapshot().consecutiveFailures, 0)
  } finally {
    paymentCircuitBreaker.reset()
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
