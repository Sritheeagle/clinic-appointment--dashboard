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
    const waEmergencyJson = await waEmergency.json()
    assert.equal(waEmergencyJson.status, 'emergency_human_guidance_sent')
    assert.equal(waEmergencyJson.paidPriorityRequired, false)
    assert.equal(waEmergencyJson.automatedTriage, false)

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

test('P0-13: Cross-channel Web+Walk-in slot race rejects double-book & Shared-DB Admin tenant isolation blocks cross-clinic leaks', async () => {
  process.env.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM = 'true'
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)

  const clinicBId = '00000000-0000-4000-8000-000000000077'
  prisma.clinics.push({
    id: clinicBId,
    slug: 'clinic-b-iso',
    name: 'Clinic B Isolation',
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
  const adminBHash = await bcrypt.hash('AdminBPass123!', 10)
  prisma.users.push({
    id: randomUUID(),
    clinicId: clinicBId,
    email: 'admin-b@clinicb.test',
    passwordHash: adminBHash,
    firstName: 'Admin',
    lastName: 'ClinicB',
    role: 'ADMIN',
    isActive: true,
    whatsappConsent: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  const { server, baseUrl } = await startTestApp(prisma)
  try {
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const adminASession = await loginAs(baseUrl, 'admin-p0@clinic.test', 'AdminPass123!')
    const adminBSession = await loginAs(baseUrl, 'admin-b@clinicb.test', 'AdminBPass123!')

    const slots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    assert.ok(slots.length >= 2)

    const [webRes, walkInRes] = await Promise.all([
      fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
        body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: slots[0].startTime }),
      }),
      fetch(`${baseUrl}/api/reception/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
        body: JSON.stringify({
          fullName: 'Walkin Racer',
          specialtyId: specId,
          doctorId: docId,
          appointmentDate: todayKey,
          startTime: slots[0].startTime,
          source: 'WALKIN',
          paymentMethod: 'CASH',
        }),
      }),
    ])
    const crossStatuses = [webRes.status, walkInRes.status].sort()
    assert.deepEqual(crossStatuses, [201, 409], `Expected [201, 409] across Web vs Walk-in explicit slot, got ${crossStatuses}`)

    // Even sequential explicit walk-in against occupied slot must be rejected
    const sequentialWalkIn = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        fullName: 'Walkin Latecomer',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slots[0].startTime,
        source: 'WALKIN',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(sequentialWalkIn.status, 409)

    // Admin A sees Clinic A users; Admin B on same DB must see ZERO Clinic A users/queue/analytics
    const adminAUsers = await (await fetch(`${baseUrl}/api/admin/users`, { headers: { cookie: adminASession.cookie } })).json()
    const adminBUsers = await (await fetch(`${baseUrl}/api/admin/users`, { headers: { cookie: adminBSession.cookie } })).json()
    const adminBQueue = await (await fetch(`${baseUrl}/api/queue/today?date=${todayKey}`, { headers: { cookie: adminBSession.cookie } })).json()
    assert.equal(adminAUsers.users.some((u) => u.email === 'doc-p0@clinic.test'), true)
    assert.equal(adminBUsers.users.some((u) => u.email === 'doc-p0@clinic.test'), false, 'Admin B must not list Clinic A staff')
    assert.equal((adminBQueue.queue ?? []).length + (adminBQueue.pendingHolds ?? []).length, 0, 'Admin B must not read Clinic A queue')
  } finally {
    server.close()
  }
})

test('P0-14: Dedicated WALKIN_QUEUE honors clinic capacity without consuming reserved slots & expired holds release slots', async () => {
  process.env.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM = 'true'
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)
  prisma.clinics[0].walkInDailyCapacity = 1

  const { server, baseUrl } = await startTestApp(prisma)
  try {
    const patientSession = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const staffSession = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')

    const beforeSlots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    assert.ok(beforeSlots.length >= 2)
    const reservedTargetSlot = beforeSlots[0]

    // 1. Unreserved WALKIN_QUEUE joins distinct walk-in capacity WITHOUT stealing scheduled slot[0]
    const walkInQueue1 = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        fullName: 'Walkin Queue One',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        source: 'WALKIN',
        walkInMode: 'WALKIN_QUEUE',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(walkInQueue1.status, 201)
    const wq1Body = await walkInQueue1.json()
    assert.equal(wq1Body.appointment.isUnreservedWalkIn, true)

    // Scheduled slot[0] MUST remain open for online WEB hold
    const afterWalkInSlots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    assert.equal(afterWalkInSlots.some((s) => s.startTime === reservedTargetSlot.startTime), true)

    // 2. Second unreserved WALKIN_QUEUE exceeds walkInDailyCapacity=1 -> 409
    const walkInQueue2 = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        fullName: 'Walkin Queue Overflow',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        source: 'WALKIN',
        walkInMode: 'WALKIN_QUEUE',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(walkInQueue2.status, 409)

    // 3. Pending WEB hold reserves slot[0] until expiry; expired hold frees slot[0]
    const webHoldRes = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientSession.cookie },
      body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: reservedTargetSlot.startTime }),
    })
    assert.equal(webHoldRes.status, 201)
    const webHoldAppt = (await webHoldRes.json()).appointment
    assert.equal(webHoldAppt.status, 'PENDING')

    const holdRow = prisma.appointments.find((a) => a.id === webHoldAppt.id)
    holdRow.reservedUntil = new Date(Date.now() - 60_000)

    const reclaimWalkIn = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffSession.cookie },
      body: JSON.stringify({
        fullName: 'Reclaim Slot Patient',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: reservedTargetSlot.startTime,
        source: 'WALKIN',
        walkInMode: 'RESERVED_SLOT',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(reclaimWalkIn.status, 201, 'Expired unpaid hold must release slot cleanly')
    assert.equal(holdRow.status, 'CANCELLED')
  } finally {
    server.close()
  }
})

test('P0-15: Deterministic ETA calculation covers same-day tick-down, tomorrow session anchoring, doctor delay, and completion', async () => {
  const { computeDoctorQueueProjection } = await import('./queue.ts')
  const docId = randomUUID()
  const clinicId = '00000000-0000-4000-8000-000000000099'
  const tz = 'Asia/Kolkata'

  // Fixed reference clock: 2026-12-30 10:15:00 IST (= 04:45:00Z), schedule 09:30 IST (= 04:00:00Z)
  const fixedNow = new Date('2026-12-30T04:45:00.000Z')
  const todayDate = new Date('2026-12-30T00:00:00.000Z')
  const tomorrowDate = new Date('2026-12-31T00:00:00.000Z')

  const makeMockDb = (sessionRow, appointmentRows) => ({
    doctorProfile: { findUnique: async () => ({ averageConsultationMinutes: 15, isAvailable: true }) },
    doctorSchedule: {
      findUnique: async () => ({
        startTime: new Date('1970-01-01T09:30:00.000Z'),
        endTime: new Date('1970-01-01T17:00:00.000Z'),
      }),
    },
    doctorSession: { findUnique: async () => sessionRow },
    doctorQueueDay: { findUnique: async () => ({ delayBufferMinutes: 0 }) },
    appointment: { findMany: async () => appointmentRows },
  })

  // 1. Delayed doctor online at 10:15 (scheduled 09:30 -> +45m delay) with active consultation started 5 min ago
  const delayedOnlineSession = {
    status: 'ONLINE',
    scheduledStartAt: new Date('2026-12-30T04:00:00.000Z'),
    actualStartAt: new Date('2026-12-30T04:45:00.000Z'),
    totalPausedMinutes: 0,
    pausedAt: null,
  }
  const activeVisitId = randomUUID()
  const waitingVisitId = randomUUID()
  const sameDayProj1 = await computeDoctorQueueProjection(
    makeMockDb(delayedOnlineSession, [
      { id: activeVisitId, status: 'IN_CONSULTATION', isEmergency: false, queuePosition: 0, startTime: new Date('2026-12-30T04:00:00.000Z'), tokenNumber: 1, consultationStartedAt: new Date('2026-12-30T04:40:00.000Z'), createdAt: fixedNow },
      { id: waitingVisitId, status: 'IN_QUEUE', isEmergency: false, queuePosition: 1, startTime: new Date('2026-12-30T04:15:00.000Z'), tokenNumber: 2, consultationStartedAt: null, createdAt: fixedNow },
    ]),
    docId,
    todayDate,
    fixedNow,
    tz,
  )
  assert.equal(sameDayProj1.doctorSession.delayMinutes, 45)
  assert.equal(sameDayProj1.entriesById.get(waitingVisitId)?.waitMinutes, 10, '5m elapsed of 15m active consult -> 10m left')

  // Completion clears active consultation -> waiting #2 immediately drops from 10m to 0m
  const sameDayAfterComplete = await computeDoctorQueueProjection(
    makeMockDb(delayedOnlineSession, [
      { id: waitingVisitId, status: 'IN_QUEUE', isEmergency: false, queuePosition: 1, startTime: new Date('2026-12-30T04:15:00.000Z'), tokenNumber: 2, consultationStartedAt: null, createdAt: fixedNow },
    ]),
    docId,
    todayDate,
    fixedNow,
    tz,
  )
  assert.equal(sameDayAfterComplete.entriesById.get(waitingVisitId)?.waitMinutes, 0)

  // 2. Tomorrow future-session anchoring: NOT_STARTED stays anchored to tomorrow 09:30 IST (2026-12-31T04:00Z), even if #1 is marked IN_CONSULTATION
  const t1Id = randomUUID()
  const t2Id = randomUUID()
  const tomorrowDbBefore = makeMockDb(null, [
    { id: t1Id, clinicId, status: 'IN_QUEUE', isEmergency: false, queuePosition: 1, startTime: new Date('2026-12-31T04:00:00.000Z'), tokenNumber: 1, consultationStartedAt: null, createdAt: fixedNow },
    { id: t2Id, clinicId, status: 'IN_QUEUE', isEmergency: false, queuePosition: 2, startTime: new Date('2026-12-31T04:15:00.000Z'), tokenNumber: 2, consultationStartedAt: null, createdAt: fixedNow },
  ])
  const tomorrowBefore = await computeDoctorQueueProjection(tomorrowDbBefore, docId, tomorrowDate, fixedNow, tz)
  const t2Before = tomorrowBefore.entriesById.get(t2Id)
  assert.ok(t2Before.estimatedStartTime.getTime() >= Date.parse('2026-12-31T04:15:00.000Z'), 'Tomorrow #2 stays anchored to tomorrow schedule')

  const tomorrowAfterComplete = await computeDoctorQueueProjection(
    makeMockDb(null, [
      { id: t2Id, clinicId, status: 'IN_QUEUE', isEmergency: false, queuePosition: 1, startTime: new Date('2026-12-31T04:15:00.000Z'), tokenNumber: 2, consultationStartedAt: null, createdAt: fixedNow },
    ]),
    docId,
    tomorrowDate,
    fixedNow,
    tz,
  )
  const t2After = tomorrowAfterComplete.entriesById.get(t2Id)
  assert.equal(
    t2After.estimatedStartTime.getTime(),
    Date.parse('2026-12-31T04:15:00.000Z'),
    'Tomorrow #2 remains accurately anchored to its scheduled 09:45 IST slot when session has not started yet',
  )
})

test('P0-16: Full multi-clinic isolation (Admin/Reception/Doctor/Patient + guessed IDs) & Emergency paid priority blocked across all channels', async () => {
  process.env.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM = 'true'
  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)

  const clinicBId = '00000000-0000-4000-8000-000000000066'
  prisma.clinics.push({
    id: clinicBId,
    slug: 'clinic-b-full',
    name: 'Clinic B Full Isolation',
    timeZone: 'Asia/Kolkata',
    consultationFeePaise: 300,
    gracePeriodMinutes: 10,
    maxRequeueCount: 2,
    reservationHoldMinutes: 10,
    requirePaymentBeforeConfirm: true,
    allowWalkInAtClinicPay: true,
    walkInDailyCapacity: 10,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  const hash = await bcrypt.hash('ClinicBPass!123', 6)
  const adminBId = randomUUID()
  const staffBId = randomUUID()
  const docBUserId = randomUUID()
  const patientBId = randomUUID()
  prisma.users.push(
    { id: adminBId, clinicId: clinicBId, email: 'adminb@clinicb.test', passwordHash: hash, firstName: 'AdmB', lastName: 'B', role: 'ADMIN', isActive: true, whatsappConsent: false, createdAt: new Date(), updatedAt: new Date() },
    { id: staffBId, clinicId: clinicBId, email: 'staffb@clinicb.test', passwordHash: hash, firstName: 'StfB', lastName: 'B', role: 'STAFF', isActive: true, whatsappConsent: false, createdAt: new Date(), updatedAt: new Date() },
    { id: docBUserId, clinicId: clinicBId, email: 'docb@clinicb.test', passwordHash: hash, firstName: 'DocB', lastName: 'B', role: 'DOCTOR', isActive: true, whatsappConsent: false, createdAt: new Date(), updatedAt: new Date() },
    { id: patientBId, clinicId: clinicBId, email: 'patb@clinicb.test', passwordHash: hash, firstName: 'PatB', lastName: 'B', role: 'PATIENT', isActive: true, whatsappConsent: false, createdAt: new Date(), updatedAt: new Date() },
  )

  const { server, baseUrl } = await startTestApp(prisma)
  try {
    const staffA = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const patientA = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')
    const adminB = await loginAs(baseUrl, 'adminb@clinicb.test', 'ClinicBPass!123')
    const staffB = await loginAs(baseUrl, 'staffb@clinicb.test', 'ClinicBPass!123')
    const docB = await loginAs(baseUrl, 'docb@clinicb.test', 'ClinicBPass!123')
    const patB = await loginAs(baseUrl, 'patb@clinicb.test', 'ClinicBPass!123')

    const slotsA = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    assert.ok(slotsA.length >= 2)

    // P0-4: Paid emergency priority MUST be rejected on Web & Reception direct endpoints + all WhatsApp triggers
    const webEmergencyBlock = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientA.cookie },
      body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: slotsA[0].startTime, isEmergency: true }),
    })
    assert.equal(webEmergencyBlock.status, 400)
    const webEmBody = await webEmergencyBlock.json()
    assert.equal(webEmBody.emergencyCare?.paymentRequired, false)

    const deskEmergencyBlock = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffA.cookie },
      body: JSON.stringify({ fullName: 'Urgent Visitor', specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: slotsA[0].startTime, source: 'WALKIN', paymentMethod: 'CASH', isEmergency: true }),
    })
    assert.equal(deskEmergencyBlock.status, 400)

    for (const payload of [
      { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ from: '919876500099', id: 'wamid.em.1', type: 'text', text: { body: 'URGENT' } }] } }] }] },
      { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ from: '919876500099', id: 'wamid.em.2', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'emergency_op', title: 'Emergency Care' } } }] } }] }] },
      { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ from: '919876500099', id: 'wamid.em.3', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: `emg_doc:${docId}`, title: 'Dr. Priya' } } }] } }] }] },
    ]) {
      const emRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      assert.equal(emRes.status, 200)
      const emJson = await emRes.json()
      assert.equal(emJson.status, 'emergency_human_guidance_sent')
      assert.equal(emJson.paidPriorityRequired, false)
    }

    // Create legitimate Clinic A Cash booking, verify Clinic B roles are denied every guessed ID
    const bookedARes = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staffA.cookie },
      body: JSON.stringify({
        fullName: 'Clinic A Patient',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slotsA[0].startTime,
        source: 'WALKIN',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(bookedARes.status, 201)
    const apptAId = (await bookedARes.json()).appointment.id

    const crossChecks = await Promise.all([
      fetch(`${baseUrl}/api/reception/receipt/${apptAId}`, { headers: { cookie: staffB.cookie } }),
      fetch(`${baseUrl}/api/payments/receipt/${apptAId}`, { headers: { cookie: patB.cookie } }),
      fetch(`${baseUrl}/api/payments/appointment/${apptAId}/verify`, { method: 'POST', headers: { cookie: staffB.cookie, 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${baseUrl}/api/appointments/${apptAId}/skip`, { method: 'POST', headers: { cookie: adminB.cookie, 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${baseUrl}/api/admin/appointments/${apptAId}/refund`, { method: 'POST', headers: { cookie: adminB.cookie, 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${baseUrl}/api/admin/sessions/${docId}/${todayKey}/cancel-preview`, { headers: { cookie: adminB.cookie } }),
      fetch(`${baseUrl}/api/doctor/session/status?doctorId=${docId}`, { headers: { cookie: adminB.cookie } }),
      fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: patB.cookie },
        body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: slotsA[1].startTime }),
      }),
    ])
    for (const r of crossChecks) {
      assert.equal([403, 404, 409].includes(r.status), true, `Expected cross-clinic denial (403/404/409), got ${r.status} for ${r.url}`)
    }
    void docB
  } finally {
    server.close()
  }
})

test('P0-17: Appointments API and Queue API return identical minute-aligned server-derived ETA across delays and four roles', async () => {
  const { computeDoctorQueueProjection } = await import('./queue.ts')
  const t1 = new Date('2026-12-30T04:45:18.442Z')
  const t2 = new Date('2026-12-30T04:45:18.474Z')
  const waitId = randomUUID()
  const activeId = randomUUID()
  const docMockId = randomUUID()
  const mockDb = {
    doctorProfile: { findUnique: async () => ({ averageConsultationMinutes: 15, isAvailable: true }) },
    doctorSchedule: { findUnique: async () => ({ startTime: new Date('1970-01-01T09:30:00.000Z'), endTime: new Date('1970-01-01T17:00:00.000Z') }) },
    doctorSession: { findUnique: async () => ({ status: 'ONLINE', scheduledStartAt: new Date('2026-12-30T04:00:00.000Z'), actualStartAt: new Date('2026-12-30T04:45:00.000Z'), totalPausedMinutes: 0, pausedAt: null }) },
    doctorQueueDay: { findUnique: async () => ({ delayBufferMinutes: 0 }) },
    appointment: {
      findMany: async () => [
        { id: activeId, status: 'IN_CONSULTATION', isEmergency: false, queuePosition: 0, startTime: new Date('2026-12-30T04:30:00.000Z'), tokenNumber: 1, consultationStartedAt: new Date('2026-12-30T04:40:00.000Z'), createdAt: t1 },
        { id: waitId, status: 'IN_QUEUE', isEmergency: false, queuePosition: 1, startTime: new Date('2026-12-30T04:45:00.000Z'), tokenNumber: 2, consultationStartedAt: null, createdAt: t1 },
      ],
    },
  }
  const p1 = await computeDoctorQueueProjection(mockDb, docMockId, new Date('2026-12-30T00:00:00.000Z'), t1, 'Asia/Kolkata')
  const p2 = await computeDoctorQueueProjection(mockDb, docMockId, new Date('2026-12-30T00:00:00.000Z'), t2, 'Asia/Kolkata')
  assert.equal(p1.entriesById.get(waitId)?.estimatedStartTime?.getTime(), p2.entriesById.get(waitId)?.estimatedStartTime?.getTime())
  assert.equal(p1.entriesById.get(waitId)?.estimatedStartTime?.toISOString().endsWith(':00.000Z'), true)

  const prisma = createStatefulClinicPrisma()
  const { docId, specId, todayKey } = await seedClinicEnvironment(prisma)
  const { server, baseUrl } = await startTestApp(prisma)
  try {
    const admin = await loginAs(baseUrl, 'admin-p0@clinic.test', 'AdminPass123!')
    const staff = await loginAs(baseUrl, 'desk-p0@clinic.test', 'StaffPass123!')
    const doctor = await loginAs(baseUrl, 'doc-p0@clinic.test', 'DocPass123!')
    const patient = await loginAs(baseUrl, 'patient-p0@clinic.test', 'PatientPass123!')

    const slots = await fetchDoctorAvailableSlots(baseUrl, specId, docId, todayKey)
    assert.ok(slots.length >= 2)

    const b1Res = await fetch(`${baseUrl}/api/reception/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staff.cookie },
      body: JSON.stringify({
        fullName: 'Walkin One',
        specialtyId: specId,
        doctorId: docId,
        appointmentDate: todayKey,
        startTime: slots[0].startTime,
        source: 'WALKIN',
        paymentMethod: 'CASH',
      }),
    })
    assert.equal(b1Res.status, 201)
    const firstId = (await b1Res.json()).appointment.id

    const b2Res = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patient.cookie },
      body: JSON.stringify({ specialtyId: specId, doctorId: docId, appointmentDate: todayKey, startTime: slots[1].startTime }),
    })
    assert.equal(b2Res.status, 201)
    const secondId = (await b2Res.json()).appointment.id
    const secondRow = prisma.appointments.find((a) => a.id === secondId)
    secondRow.status = 'IN_QUEUE'
    secondRow.paymentStatus = 'PAID'
    secondRow.tokenNumber = 2
    // Inject intentionally stale DB estimatedStartTime (99 minutes earlier) to verify live projection takes precedence
    secondRow.estimatedStartTime = new Date(Date.now() - 99 * 60_000)

    const firstRow = prisma.appointments.find((a) => a.id === firstId)
    firstRow.status = 'IN_QUEUE'

    const startDocRes = await fetch(`${baseUrl}/api/doctor/session/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctor.cookie },
      body: JSON.stringify({ status: 'ONLINE', doctorId: docId, sessionDate: todayKey }),
    })
    assert.equal(startDocRes.status, 200)

    const callNextRes = await fetch(`${baseUrl}/api/doctor/call-next`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctor.cookie },
      body: JSON.stringify({ queueDate: todayKey }),
    })
    assert.equal(callNextRes.status, 200)

    const startConsultRes = await fetch(`${baseUrl}/api/appointments/${firstId}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: doctor.cookie },
      body: JSON.stringify({ status: 'IN_CONSULTATION' }),
    })
    assert.equal(startConsultRes.status, 200)

    const completeRes = await fetch(`${baseUrl}/api/doctor/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctor.cookie },
      body: JSON.stringify({ appointmentId: firstId, symptoms: 'Fever', diagnosis: 'Viral', prescriptions: 'Paracetamol' }),
    })
    assert.equal(completeRes.status, 201)

    // Sequentially read Patient (/api/appointments) then 50ms later Staff/Doctor/Admin (/api/queue/today)
    const patientAppts = await (await fetch(`${baseUrl}/api/appointments?date=${todayKey}`, { headers: { cookie: patient.cookie } })).json()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const staffQueue = await (await fetch(`${baseUrl}/api/queue/today?date=${todayKey}`, { headers: { cookie: staff.cookie } })).json()
    const docQueue = await (await fetch(`${baseUrl}/api/queue/today?date=${todayKey}`, { headers: { cookie: doctor.cookie } })).json()
    const adminQueue = await (await fetch(`${baseUrl}/api/queue/today?date=${todayKey}`, { headers: { cookie: admin.cookie } })).json()

    const patItem = patientAppts.appointments.find((a) => a.id === secondId)
    const staffItem = staffQueue.queue.find((a) => a.id === secondId)
    const docItem = docQueue.queue.find((a) => a.id === secondId)
    const adminItem = adminQueue.queue.find((a) => a.id === secondId)

    assert.ok(patItem?.estimatedStartTime)
    assert.equal(Date.parse(patItem.estimatedStartTime), Date.parse(staffItem.estimatedStartTime))
    assert.equal(Date.parse(docItem.estimatedStartTime), Date.parse(staffItem.estimatedStartTime))
    assert.equal(Date.parse(adminItem.estimatedStartTime), Date.parse(staffItem.estimatedStartTime))
  } finally {
    server.close()
  }
})
