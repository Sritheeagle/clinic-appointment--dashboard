process.env.SKIP_WORKFLOW_TEST = '1'
process.env.JWT_SECRET ??= 'test-only-secret-with-more-than-thirty-two-bytes'
process.env.PUBLIC_PAYMENT_SIGNING_SECRET ??= 'test-only-public-signing-secret-123456'
process.env.RAZORPAY_KEY_ID ??= 'rzp_test_U9av4MNfqENdmF'
process.env.RAZORPAY_KEY_SECRET ??= 'test_secret_not_real_1234567890'
process.env.RAZORPAY_WEBHOOK_SECRET ??= 'test_webhook_secret_not_real_1234567890'
process.env.CLINIC_TIME_ZONE = 'Asia/Kolkata'
process.env.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM = 'true'
process.env.WHATSAPP_SIMULATED_MODE = 'true'

import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import bcrypt from 'bcryptjs'
import { test } from 'node:test'
import { createApp } from './app.ts'
import { createStatefulClinicPrisma } from './doctor-patient-workflow.test.js'
import { getClinicDateKey } from './time.ts'

async function startTestApp(prisma) {
  const app = createApp(prisma, { disableBackgroundWorkers: true, disableStartupValidation: true })
  const server = app.listen(0)
  await once(server, 'listening')
  const { port } = server.address()
  return { server, baseUrl: `http://127.0.0.1:${port}` }
}

async function seedClinicEnvironment(prisma) {
  const adminHash = await bcrypt.hash('AdminPass123!', 10)
  const docHash = await bcrypt.hash('DocPass123!', 10)
  const staffHash = await bcrypt.hash('StaffPass123!', 10)
  const patientHash = await bcrypt.hash('PatientPass123!', 10)

  const todayKey = getClinicDateKey(new Date(), 'Asia/Kolkata')
  const dayOfWeek = new Date(`${todayKey}T00:00:00Z`).getUTCDay()
  const adminId = randomUUID()
  const staffId = randomUUID()
  const docUserId = randomUUID()
  const docId = randomUUID()
  const patientUserId = randomUUID()
  const specId = '00000000-0000-4000-8000-000000000001'

  prisma.users.push(
    {
      id: adminId,
      clinicId: '00000000-0000-4000-8000-000000000099',
      email: 'admin-p0@clinic.test',
      passwordHash: adminHash,
      firstName: 'Clinic',
      lastName: 'Admin',
      role: 'ADMIN',
      isActive: true,
      whatsappConsent: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: staffId,
      clinicId: '00000000-0000-4000-8000-000000000099',
      email: 'desk-p0@clinic.test',
      passwordHash: staffHash,
      firstName: 'Front',
      lastName: 'Desk',
      role: 'STAFF',
      isActive: true,
      whatsappConsent: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: docUserId,
      clinicId: '00000000-0000-4000-8000-000000000099',
      email: 'doc-p0@clinic.test',
      username: 'drpriya',
      passwordHash: docHash,
      firstName: 'Priya',
      lastName: 'Nair',
      role: 'DOCTOR',
      isActive: true,
      whatsappConsent: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: patientUserId,
      clinicId: '00000000-0000-4000-8000-000000000099',
      email: 'patient-p0@clinic.test',
      phone: '+919999888877',
      passwordHash: patientHash,
      firstName: 'Kiran',
      lastName: 'Rao',
      role: 'PATIENT',
      isActive: true,
      whatsappConsent: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  )

  prisma.doctorProfiles.push({
    id: docId,
    clinicId: '00000000-0000-4000-8000-000000000099',
    userId: docUserId,
    specialtyId: specId,
    isAvailable: true,
    averageConsultationMinutes: 15,
  })

  for (let d = 0; d < 7; d += 1) {
    prisma.schedules.push({
      id: randomUUID(),
      doctorId: docId,
      dayOfWeek: d,
      startTime: new Date('1970-01-01T00:15:00Z'),
      endTime: new Date('1970-01-01T23:45:00Z'),
      breakStart: null,
      breakEnd: null,
      slotDurationMinutes: 15,
    })
  }

  return { adminId, staffId, docUserId, docId, patientUserId, specId, todayKey, dayOfWeek }
}

async function loginAs(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  assert.equal(res.status, 200, `Login failed for ${email}`)
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
  return { cookie, data: await res.json() }
}

async function fetchDoctorAvailableSlots(baseUrl, specId, doctorId, dateKey) {
  const res = await fetch(`${baseUrl}/api/slots?specialtyId=${specId}&date=${dateKey}`)
  assert.equal(res.status, 200)
  const data = await res.json()
  const docEntry = (data.doctors ?? []).find((d) => d.doctorId === doctorId)
  return docEntry?.availableSlots ?? []
}

test('P0-1 & P0-2: Last-slot concurrency across channels + Unpaid hold untokenized & hidden from Doctor queue + Mismatch review + Atomic capture & idempotency', async () => {
  process.env.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM = 'true'
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)
  const { server, baseUrl } = await startTestApp(prisma)

  try {
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const doctorSession = await loginAs(baseUrl, 'doc-p0@clinic.test', 'DocPass123!')
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')

    const slots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    const availableSlot = slots[0]
    assert.ok(availableSlot, 'Expected an available slot')

    // 1. Concurrent booking race across Web + Patient retries for SAME slot
    const [r1, r2, r3] = await Promise.all([
      fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
        body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: availableSlot.startTime, healthIssue: 'Headache' }),
      }),
      fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
        body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: availableSlot.startTime, healthIssue: 'Fever' }),
      }),
      fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
        body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: availableSlot.startTime, healthIssue: 'Cold' }),
      }),
    ])
    const statuses = [r1.status, r2.status, r3.status].sort()
    assert.deepEqual(statuses, [201, 409, 409], `Expected one winner and two 409 conflicts, got ${statuses}`)

    const winnerRes = [r1, r2, r3].find((r) => r.status === 201)
    const winnerBody = await winnerRes.json()
    const holdApptId = winnerBody.appointment.id
    assert.equal(winnerBody.appointment.status, 'PENDING')
    assert.equal(winnerBody.appointment.tokenNumber, null, 'Unpaid hold MUST NOT allocate an OP token number')

    // 2. Doctor active queue MUST exclude unpaid PENDING hold; Staff sees it in pendingHolds
    const docQueueRes = await fetch(`${baseUrl}/api/queue/today`, { headers: { cookie: doctorSession.cookie } })
    const docQueue = await docQueueRes.json()
    assert.equal(docQueue.queue.some((q) => q.id === holdApptId), false, 'Doctor active queue must not show unpaid pending hold')

    const staffQueueRes = await fetch(`${baseUrl}/api/queue/today`, { headers: { cookie: staffSession.cookie } })
    const staffQueue = await staffQueueRes.json()
    assert.equal(staffQueue.pendingHolds.some((h) => h.id === holdApptId), true, 'Staff must see unpaid hold in pendingHolds')

    // 3. Payment mismatch webhook -> flagged MISMATCH_REVIEW, still untokenized
    const orderId = 'order_test_p0_001'
    prisma.payments.push({
      id: randomUUID(),
      clinicId: '00000000-0000-4000-8000-000000000099',
      appointmentId: holdApptId,
      userId: winnerBody.appointment.patientId,
      amountPaise: 200,
      currency: 'INR',
      provider: 'RAZORPAY',
      providerOrderId: orderId,
      providerPaymentId: null,
      status: 'PENDING',
      idempotencyKey: `idem-${orderId}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const mismatchPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_mismatch_001',
            order_id: orderId,
            amount: 100, // Underpaid! Expected 200
            currency: 'INR',
          },
        },
      },
    })
    const mismatchSig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(mismatchPayload).digest('hex')
    const mismatchWebhook = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': mismatchSig },
      body: mismatchPayload,
    })
    assert.equal(mismatchWebhook.status, 200)
    assert.equal((await mismatchWebhook.json()).status, 'mismatch_flagged')

    const afterMismatchAppt = prisma.appointments.find((a) => a.id === holdApptId)
    assert.equal(afterMismatchAppt.status, 'PENDING')
    assert.equal(afterMismatchAppt.tokenNumber, null)

    // 4. Valid /api/payments/verify signature confirms appointment atomically + allocates Token #1
    const payRow = prisma.payments.find((p) => p.providerOrderId === orderId)
    payRow.status = 'PENDING'
    const rzpPaymentId = 'pay_valid_p0_001'
    const validSignature = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${rzpPaymentId}`)
      .digest('hex')
    const verifyRes = await fetch(`${baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({
        razorpay_order_id: orderId,
        razorpay_payment_id: rzpPaymentId,
        razorpay_signature: validSignature,
      }),
    })
    assert.equal(verifyRes.status, 200)
    const verified = await verifyRes.json()
    assert.equal(verified.status, 'CAPTURED')
    assert.equal(verified.appointment.status, 'CONFIRMED')
    assert.equal(verified.appointment.tokenNumber, 1)

    // 5. Duplicate webhook replay returns idempotent_duplicate with original tokenNumber
    const dupPayload = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: rzpPaymentId, order_id: orderId, amount: 200, currency: 'INR' } } },
    })
    const dupSig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(dupPayload).digest('hex')
    const dupWebhook = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': dupSig },
      body: dupPayload,
    })
    assert.equal((await dupWebhook.json()).status, 'idempotent_duplicate')
    assert.equal(prisma.appointments.find((a) => a.id === holdApptId).tokenNumber, 1)

    // 6. Prevent paying twice for already confirmed booking
    const doublePay = await fetch(`${baseUrl}/api/payments/initiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ appointmentId: holdApptId }),
    })
    assert.equal(doublePay.status, 409)
  } finally {
    server.close()
  }
})

test('P0-3 & P0-7: Consistent server ETA across Patient/Doctor/Admin + Doctor Online + Active consult guard + Skip grace vs Requeue', async () => {
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)
  const { server, baseUrl } = await startTestApp(prisma)

  try {
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const doctorSession = await loginAs(baseUrl, 'doc-p0@clinic.test', 'DocPass123!')
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const adminSession = await loginAs(baseUrl, 'admin-p0@clinic.test', 'AdminPass123!')

    const available = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)

    const b1Res = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        patientUserId: patientSession.data.user.id,
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: available[0].startTime,
        paymentMethod: 'CASH',
        source: 'WALKIN',
      }),
    })
    assert.equal(b1Res.status, 201)
    const b2Res = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        patientUserId: patientSession.data.user.id,
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: available[1].startTime,
        paymentMethod: 'CASH',
        source: 'PHONE',
      }),
    })
    assert.equal(b2Res.status, 201)
    const a1 = (await b1Res.json()).appointment
    const a2 = (await b2Res.json()).appointment
    assert.equal(a1.tokenNumber, 1)
    assert.equal(a2.tokenNumber, 2)

    const onlineRes = await fetch(`${baseUrl}/api/doctor/session/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
      body: JSON.stringify({ status: 'ONLINE' }),
    })
    assert.equal(onlineRes.status, 200)

    const [pAppts, dQueue, admQueue] = await Promise.all([
      fetch(`${baseUrl}/api/appointments`, { headers: { cookie: patientSession.cookie } }).then((r) => r.json()),
      fetch(`${baseUrl}/api/queue/today`, { headers: { cookie: doctorSession.cookie } }).then((r) => r.json()),
      fetch(`${baseUrl}/api/queue/today`, { headers: { cookie: adminSession.cookie } }).then((r) => r.json()),
    ])
    const patientA2 = pAppts.appointments.find((x) => x.id === a2.id)
    const docA2 = dQueue.queue.find((x) => x.id === a2.id)
    const adminA2 = admQueue.queue.find((x) => x.id === a2.id)
    assert.equal(patientA2.waitMinutes, docA2.waitMinutes, 'Patient and Doctor estimated wait MUST match')
    assert.equal(docA2.waitMinutes, adminA2.waitMinutes, 'Doctor and Admin estimated wait MUST match')
    assert.equal(patientA2.doctorSession?.status, 'ONLINE')

    const call1 = await fetch(`${baseUrl}/api/doctor/call-next`, {
      method: 'POST',
      headers: { cookie: doctorSession.cookie },
    })
    assert.equal(call1.status, 200)
    const start1 = await fetch(`${baseUrl}/api/appointments/${a1.id}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
      body: JSON.stringify({ status: 'IN_CONSULTATION' }),
    })
    assert.equal(start1.status, 200)
    const callBlocked = await fetch(`${baseUrl}/api/doctor/call-next`, {
      method: 'POST',
      headers: { cookie: doctorSession.cookie },
    })
    assert.equal(callBlocked.status, 409, 'Must not interrupt active consultation')

    const skipRes = await fetch(`${baseUrl}/api/appointments/${a2.id}/skip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
      body: JSON.stringify({ reason: 'Not in waiting hall' }),
    })
    assert.equal(skipRes.status, 200)
    const skipped = await skipRes.json()
    assert.equal(skipped.appointment.status, 'SKIPPED')
    assert.ok(skipped.graceExpiresAt)

    const requeueRes = await fetch(`${baseUrl}/api/appointments/${a2.id}/requeue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({ reason: 'Returned within grace window' }),
    })
    assert.equal(requeueRes.status, 200)
    const requeued = await requeueRes.json()
    assert.equal(requeued.withinGrace, true)
    assert.equal(requeued.appointment.status, 'IN_QUEUE')
    assert.equal(requeued.appointment.tokenNumber, 2, 'Original token #2 must remain immutable')
  } finally {
    server.close()
  }
})

test('P0-5: Doctor session cancellation -> Reschedule reusing payment vs Refund + race block', async () => {
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)
  const { server, baseUrl } = await startTestApp(prisma)

  try {
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const adminSession = await loginAs(baseUrl, 'admin-p0@clinic.test', 'AdminPass123!')

    const todaySlots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    const tomorrow = new Date(Date.parse(`${todayKey}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10)
    const tomorrowSlots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, tomorrow)

    const b1 = await (await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        patientUserId: patientSession.data.user.id,
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: todaySlots[0].startTime,
        paymentMethod: 'CASH',
      }),
    })).json()
    const b2 = await (await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        patientUserId: patientSession.data.user.id,
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: todaySlots[1].startTime,
        paymentMethod: 'CASH',
      }),
    })).json()

    const previewRes = await fetch(`${baseUrl}/api/admin/sessions/${docId}/${todayKey}/cancel-preview`, {
      headers: { cookie: adminSession.cookie },
    })
    assert.equal(previewRes.status, 200)
    assert.equal((await previewRes.json()).affectedCount, 2)

    const cancelRes = await fetch(`${baseUrl}/api/admin/sessions/${docId}/${todayKey}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminSession.cookie },
      body: JSON.stringify({ reason: 'Hospital duty emergency' }),
    })
    assert.equal(cancelRes.status, 200)
    assert.equal((await cancelRes.json()).affectedCount, 2)

    const reschedRes = await fetch(`${baseUrl}/api/appointments/${b1.appointment.id}/disruption-choice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({
        choice: 'RESCHEDULE',
        doctorId: docId,
        appointmentDate: tomorrow,
        startTime: tomorrowSlots[0].startTime,
      }),
    })
    assert.equal(reschedRes.status, 200)
    const reschedJson = await reschedRes.json()
    assert.equal(reschedJson.appointment.status, 'CONFIRMED')
    assert.equal(reschedJson.appointment.rescheduledFromId, b1.appointment.id)

    const raceRefund = await fetch(`${baseUrl}/api/appointments/${b1.appointment.id}/disruption-choice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ choice: 'REFUND' }),
    })
    assert.equal(raceRefund.status, 409)

    const refundChoice = await fetch(`${baseUrl}/api/appointments/${b2.appointment.id}/disruption-choice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ choice: 'REFUND' }),
    })
    assert.equal(refundChoice.status, 200)
    const { refundRequest } = await refundChoice.json()
    assert.ok(refundRequest.id)

    const processRefund = await fetch(`${baseUrl}/api/admin/refunds/${refundRequest.id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminSession.cookie },
      body: JSON.stringify({}),
    })
    assert.equal(processRefund.status, 200)
    assert.equal((await processRefund.json()).refundRequest.status, 'PROCESSED')
  } finally {
    server.close()
  }
})

test('P0-6: Three family members sharing same phone -> separate profiles/tokens & adult caregiver history isolation', async () => {
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)
  const { server, baseUrl } = await startTestApp(prisma)

  try {
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const doctorSession = await loginAs(baseUrl, 'doc-p0@clinic.test', 'DocPass123!')

    const spouseRes = await fetch(`${baseUrl}/api/dependants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ fullName: 'Lakshmi Rao', gender: 'Female', age: 29, relationship: 'Spouse' }),
    })
    const childRes = await fetch(`${baseUrl}/api/dependants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ fullName: 'Aarav Rao', gender: 'Male', age: 6, relationship: 'Child' }),
    })
    assert.equal(spouseRes.status, 201)
    assert.equal(childRes.status, 201)
    const spouse = (await spouseRes.json()).dependant
    const child = (await childRes.json()).dependant
    assert.equal(spouse.canViewHistory, false, 'Adult spouse history must default private')
    assert.equal(child.canViewHistory, true, 'Minor child history accessible to guardian')

    const slots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)

    // Book 3 distinct tokens sharing same phone account: Self + Spouse + Child
    const selfRes = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        patientUserId: patientSession.data.user.id,
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slots[0].startTime,
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(selfRes.status, 201)
    const selfAppt = (await selfRes.json()).appointment

    // Spouse & Child via /api/appointments (preserving dependantId)
    process.env.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM = 'false'
    const spouseBook = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slots[1].startTime,
        dependantId: spouse.id,
      }),
    })
    const childBook = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slots[2].startTime,
        dependantId: child.id,
      }),
    })
    assert.equal(spouseBook.status, 201)
    assert.equal(childBook.status, 201)
    const spouseAppt = (await spouseBook.json()).appointment
    const childAppt = (await childBook.json()).appointment
    assert.deepEqual([selfAppt.tokenNumber, spouseAppt.tokenNumber, childAppt.tokenNumber], [1, 2, 3])

    for (const appt of [spouseAppt, childAppt]) {
      await fetch(`${baseUrl}/api/appointments/${appt.id}/status`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
        body: JSON.stringify({ status: 'IN_QUEUE' }),
      })
      await fetch(`${baseUrl}/api/appointments/${appt.id}/status`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
        body: JSON.stringify({ status: 'IN_CONSULTATION' }),
      })
      await fetch(`${baseUrl}/api/doctor/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
        body: JSON.stringify({
          appointmentId: appt.id,
          symptoms: 'Clinical test symptom',
          diagnosis: `Diagnosis-${appt.id.slice(0, 6)}`,
          prescriptions: 'Rest',
        }),
      })
    }

    const listRes = await (await fetch(`${baseUrl}/api/appointments`, { headers: { cookie: patientSession.cookie } })).json()
    const spouseRow = listRes.appointments.find((a) => a.id === spouseAppt.id)
    const childRow = listRes.appointments.find((a) => a.id === childAppt.id)
    assert.equal(spouseRow.medicalHistory, null, 'Unauthorized caregiver must not view adult clinical history')
    assert.ok(childRow.medicalHistory, 'Guardian can view minor child clinical history')

    await fetch(`${baseUrl}/api/dependants/${spouse.id}/authorization`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ canViewHistory: true }),
    })
    const listGranted = await (await fetch(`${baseUrl}/api/appointments`, { headers: { cookie: patientSession.cookie } })).json()
    assert.ok(listGranted.appointments.find((a) => a.id === spouseAppt.id).medicalHistory)
  } finally {
    server.close()
  }
})

test('P0-4, P0-8, P0-9, P0-10, P0-11, P0-12: WhatsApp My Token/Emergency/Simulated + Walk-in Cash/Waiver/Reprint + Outage Replay + Two-Clinic Isolation + Consent Withdrawal', async () => {
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)

  const clinicBId = '00000000-0000-4000-8000-000000000088'
  prisma.clinics.push({
    id: clinicBId,
    slug: 'clinic-b',
    name: 'Clinic B',
    timeZone: 'Asia/Kolkata',
    consultationFeePaise: 300,
    gracePeriodMinutes: 10,
    maxRequeueCount: 2,
    reservationHoldMinutes: 10,
    requirePaymentBeforeConfirm: true,
    allowWalkInAtClinicPay: true,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const patientBId = randomUUID()
  prisma.users.push({
    id: patientBId,
    clinicId: clinicBId,
    email: 'patient-b@clinicb.test',
    passwordHash: await bcrypt.hash('PassB123!', 10),
    firstName: 'Ravi',
    lastName: 'Babu',
    role: 'PATIENT',
    isActive: true,
    whatsappConsent: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const apptBId = randomUUID()
  prisma.appointments.push({
    id: apptBId,
    clinicId: clinicBId,
    patientId: patientBId,
    doctorId: docId,
    specialtyId: specId,
    appointmentDate: new Date(`${todayKey}T00:00:00Z`),
    startTime: new Date(`${todayKey}T09:00:00Z`),
    endTime: new Date(`${todayKey}T09:15:00Z`),
    tokenNumber: 1,
    status: 'CONFIRMED',
    paymentStatus: 'CASH_COLLECTED',
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  const { server, baseUrl } = await startTestApp(prisma)

  try {
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const adminSession = await loginAs(baseUrl, 'admin-p0@clinic.test', 'AdminPass123!')
    const doctorSession = await loginAs(baseUrl, 'doc-p0@clinic.test', 'DocPass123!')
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')

    // P0-8: Reception walk-in patient without email, collect CASH, reprint receipt idempotently
    const walkInPatientRes = await fetch(`${baseUrl}/api/reception/patients`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({ fullName: 'Sita Devi', contactPhone: '+919876500001', gender: 'Female', age: 42 }),
    })
    assert.equal(walkInPatientRes.status, 201)
    const walkInUser = (await walkInPatientRes.json()).patient

    const slots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    const cashBook = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        patientUserId: walkInUser.userId,
        patientProfileId: walkInUser.patientProfileId,
        contactPhone: '+919876500001',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slots[0].startTime,
        source: 'WALKIN',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(cashBook.status, 201)
    const cashJson = await cashBook.json()
    assert.equal(cashJson.appointment.tokenNumber, 1)
    assert.ok(cashJson.payment.receiptNumber)

    const payCountBefore = prisma.payments.length
    const receipt1 = await (await fetch(`${baseUrl}/api/reception/receipt/${cashJson.appointment.id}`, { headers: { cookie: staffSession.cookie } })).json()
    const receipt2 = await (await fetch(`${baseUrl}/api/reception/receipt/${cashJson.appointment.id}`, { headers: { cookie: staffSession.cookie } })).json()
    assert.equal(receipt1.receipt.receiptNumber, receipt2.receipt.receiptNumber)
    assert.equal(prisma.payments.length, payCountBefore)

    // P0-9: Outage sheet + idempotent outage replay
    const sheetRes = await fetch(`${baseUrl}/api/reception/outage-sheet`, { headers: { cookie: staffSession.cookie } })
    assert.equal(sheetRes.status, 200)
    const sheetJson = await sheetRes.json()
    assert.ok(sheetJson.roster.some((r) => r.appointmentId === cashJson.appointment.id))

    const replayPayload = {
      items: [
        {
          localTempRef: `OUTAGE-01-${todayKey}`,
          actionType: 'WALKIN_BOOKING',
          fullName: 'Offline Visitor',
          doctorId: docId,
          specialtyId: specId,
          appointmentDate: todayKey,
          paymentMethod: 'CASH',
          recordedAt: slots[1].startTime,
        },
        {
          localTempRef: `OUTAGE-CONFLICT-${todayKey}`,
          actionType: 'WALKIN_BOOKING',
          fullName: 'Conflict Visitor',
          doctorId: docId,
          specialtyId: specId,
          appointmentDate: todayKey,
          paymentMethod: 'CASH',
          recordedAt: slots[0].startTime,
        },
      ],
    }
    const replay1 = await (await fetch(`${baseUrl}/api/reception/outage-replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify(replayPayload),
    })).json()
    assert.equal(replay1.results.some((r) => r.localTempRef === `OUTAGE-01-${todayKey}` && r.status === 'SYNCED'), true)
    assert.equal(replay1.results.some((r) => r.localTempRef === `OUTAGE-CONFLICT-${todayKey}` && r.status === 'CONFLICT'), true)

    const replay2 = await (await fetch(`${baseUrl}/api/reception/outage-replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify(replayPayload),
    })).json()
    assert.equal(replay2.results[0].status, 'IDEMPOTENT_ALREADY_SYNCED')

    // P0-10: Two-clinic isolation: Clinic A doctor cannot touch Clinic B appointment
    const crossDocRes = await fetch(`${baseUrl}/api/appointments/${apptBId}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: doctorSession.cookie },
      body: JSON.stringify({ status: 'IN_QUEUE' }),
    })
    assert.equal([403, 404].includes(crossDocRes.status), true, 'Cross-clinic appointment update must be denied')

    // P0-11: Consent withdrawal + Data export
    const withdrawRes = await fetch(`${baseUrl}/api/auth/consent/withdraw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ reason: 'Patient opted out' }),
    })
    assert.equal(withdrawRes.status, 200)
    assert.equal(prisma.consentRecords.length > 0, true)

    const exportRes = await fetch(`${baseUrl}/api/auth/export-data`, {
      headers: { cookie: patientSession.cookie },
    })
    assert.equal(exportRes.status, 200)
    const exportData = await exportRes.json()
    assert.equal(exportData.profile.email, 'patient-p0@clinic.test')

    // P0-4: WhatsApp My OP Token & Emergency direct care guidance in simulated mode
    const waEmergency = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{
          changes: [{
            value: {
              messages: [{ from: '919876500001', id: 'wamid.test.1', type: 'text', text: { body: 'EMERGENCY' } }],
            },
          }],
        }],
      }),
    })
    assert.equal(waEmergency.status, 200)

    const waToken = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{
          changes: [{
            value: {
              messages: [{ from: '919876500001', id: 'wamid.test.2', type: 'text', text: { body: 'My OP Token' } }],
            },
          }],
        }],
      }),
    })
    assert.equal(waToken.status, 200)
    const waTokenJson = await waToken.json()
    assert.equal(waTokenJson.status, 'payment_verified')
    assert.equal(waTokenJson.tokenNumber, 1)
    const configRes = await (await fetch(`${baseUrl}/api/admin/config-status`, { headers: { cookie: adminSession.cookie } })).json()
    assert.equal(configRes.simulatedWhatsAppLog.length >= 1, true)

    // P0-12: Pilot metrics & Reconciliation
    const reconRes = await (await fetch(`${baseUrl}/api/admin/reconciliation`, { headers: { cookie: adminSession.cookie } })).json()
    const pilotRes = await (await fetch(`${baseUrl}/api/admin/pilot-metrics?days=7`, { headers: { cookie: adminSession.cookie } })).json()
    assert.equal(reconRes.summary.cashCollectedPaise >= 200, true)
    assert.equal(pilotRes.bySource.WALKIN >= 1, true)
  } finally {
    server.close()
  }
})
