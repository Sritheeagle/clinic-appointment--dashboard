import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const databaseUrl = process.env.E2E_DATABASE_URL

if (!databaseUrl) {
  throw new Error('E2E_DATABASE_URL is required.')
}

const parsedDatabaseUrl = new URL(databaseUrl)

if (
  parsedDatabaseUrl.pathname !== '/clinic_e2e_test'
  || !['127.0.0.1', 'localhost'].includes(parsedDatabaseUrl.hostname)
) {
  throw new Error('End-to-end tests only run against the local clinic_e2e_test database.')
}

process.env.DATABASE_URL = databaseUrl
process.env.JWT_SECRET = 'clinic-e2e-only-secret-that-is-never-used-outside-tests'
process.env.NODE_ENV = 'test'
process.env.COOKIE_SECURE = 'false'
process.env.CLINIC_TIME_ZONE = 'Asia/Kolkata'
for (const key of [
  'META_ACCESS_TOKEN',
  'META_PHONE_NUMBER_ID',
  'META_GRAPH_API_VERSION',
  'META_TEMPLATE_BOOKING',
  'META_TEMPLATE_QUEUE_READY',
  'META_TEMPLATE_DELAY_ALERT',
]) {
  delete process.env[key]
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    env: process.env,
    stdio: 'inherit',
  })

  if (result.error) {
    throw result.error
  }

  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}.`)
  }
}

function compose(args) {
  run('docker', ['compose', '--profile', 'e2e', ...args])
}

function deployMigrations() {
  const prismaCli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url))
  run(process.execPath, [prismaCli, 'migrate', 'deploy'])
}

function parseCookie(response, role) {
  const setCookie = response.headers.get('set-cookie')
  assert.ok(setCookie, `${role} login must issue a session cookie.`)
  assert.match(setCookie, /HttpOnly/i, `${role} session cookie must be HttpOnly.`)

  const cookie = setCookie.split(';', 1)[0]
  const token = cookie.slice('clinic_session='.length)
  const claims = jwt.verify(token, process.env.JWT_SECRET, {
    issuer: 'clinic-api',
    audience: 'clinic-web',
  })
  assert.equal(claims.role, role, `${role} login must issue a role-bound session.`)

  return cookie
}

async function request(baseUrl, path, { method = 'GET', cookie, body } = {}) {
  const headers = {}
  if (cookie) headers.Cookie = cookie
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()

  return {
    response,
    data: text ? JSON.parse(text) : null,
  }
}

function assertStatus(result, expected, label) {
  assert.equal(
    result.response.status,
    expected,
    `${label} returned ${result.response.status}: ${JSON.stringify(result.data)}`,
  )
}

function tomorrow(dateKey) {
  const date = new Date(`${dateKey}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

async function registerAndLogin(baseUrl, email, firstName) {
  const password = 'e2e-patient-password-123'
  const registration = await request(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: { email, password, firstName, lastName: 'Test' },
  })
  assertStatus(registration, 201, 'Patient registration')
  const registrationCookie = parseCookie(registration.response, 'PATIENT')

  const logout = await request(baseUrl, '/api/auth/logout', {
    method: 'POST',
    cookie: registrationCookie,
  })
  assertStatus(logout, 204, 'Patient logout after registration')

  const login = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { email, password },
  })
  assertStatus(login, 200, 'Patient login')
  return { cookie: parseCookie(login.response, 'PATIENT'), user: registration.data.user }
}

async function closeServer(server) {
  if (!server) return
  server.close()
  await once(server, 'close')
}

async function main() {
  let prisma
  let server
  let dockerDatabaseStarted = false
  const createdUserIds = []
  const createdAppointmentIds = []
  let createdDoctorProfileId
  let createdSpecialtyId

  try {
    if (process.env.E2E_START_DOCKER_DB === 'true') {
      compose(['up', '-d', '--wait', 'db-e2e'])
      dockerDatabaseStarted = true
    }

    deployMigrations()

    const [{ prisma: database }, { UserRole }, { createApp }, { getClinicDateKey, getClinicWeekday }] =
      await Promise.all([
        import('../server/db.ts'),
        import('../server/generated/prisma/client.ts'),
        import('../server/app.ts'),
        import('../server/time.ts'),
      ])
    prisma = database
    await prisma.$connect()

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`
    const adminEmail = `e2e-admin-${suffix}@example.test`
    const adminPassword = 'e2e-admin-password-123'
    const admin = await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 4),
        firstName: 'E2E',
        lastName: 'Admin',
        role: UserRole.ADMIN,
      },
      select: { id: true },
    })
    createdUserIds.push(admin.id)

    server = createApp().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseUrl = `http://127.0.0.1:${server.address().port}`

    const health = await request(baseUrl, '/api/healthz')
    assertStatus(health, 200, 'Database health check')
    assert.equal(health.data.status, 'ok')
    assert.equal(health.data.database?.paymentsTable, 'verified')
    assert.equal(health.data.database?.foreignKeysVerified, true)
    console.log('PASS system health, PostgreSQL connectivity, and clinic_payments FK verification')

    const unauthenticatedAppointments = await request(baseUrl, '/api/appointments')
    assertStatus(unauthenticatedAppointments, 401, 'Unauthenticated appointments request')

    const adminLogin = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: adminEmail, password: adminPassword },
    })
    assertStatus(adminLogin, 200, 'Admin login')
    const adminCookie = parseCookie(adminLogin.response, 'ADMIN')
    const adminSpecialties = await request(baseUrl, '/api/admin/specialties', { cookie: adminCookie })
    assertStatus(adminSpecialties, 200, 'Admin specialties access')

    const createdSpecialty = await request(baseUrl, '/api/admin/specialties', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: `E2E Dermatology ${suffix}`, description: 'Temporary end-to-end test specialty.' },
    })
    assertStatus(createdSpecialty, 201, 'Admin specialty creation')
    createdSpecialtyId = createdSpecialty.data.specialty.id

    const doctorEmail = `e2e-doctor-${suffix}@example.test`
    const doctorPassword = 'e2e-doctor-password-123'
    const doctorOnboarding = await request(baseUrl, '/api/admin/users', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        email: doctorEmail,
        password: doctorPassword,
        firstName: 'E2E',
        lastName: 'Doctor',
        phone: `+1555${String(Date.now()).slice(-7)}`,
        role: 'DOCTOR',
        specialtyId: createdSpecialtyId,
      },
    })
    assertStatus(doctorOnboarding, 201, 'Admin doctor onboarding')
    createdUserIds.push(doctorOnboarding.data.user.id)
    createdDoctorProfileId = doctorOnboarding.data.user.doctorProfile.id

    const duplicateDoctor = await request(baseUrl, '/api/admin/users', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        email: doctorEmail,
        password: doctorPassword,
        firstName: 'Duplicate',
        lastName: 'Doctor',
        phone: '+447700900123',
        role: 'DOCTOR',
        specialtyId: createdSpecialtyId,
      },
    })
    assertStatus(duplicateDoctor, 409, 'Duplicate doctor email rejection')

    const dateKey = tomorrow(getClinicDateKey(new Date(), process.env.CLINIC_TIME_ZONE))
    const weekday = getClinicWeekday(dateKey)
    const schedule = await request(
      baseUrl,
      `/api/admin/doctors/${createdDoctorProfileId}/schedule/${weekday}`,
      {
        method: 'PUT',
        cookie: adminCookie,
        body: {
          startTime: '09:00',
          endTime: '17:00',
          breakStart: '12:00',
          breakEnd: '13:00',
          slotDurationMinutes: 15,
        },
      },
    )
    assertStatus(schedule, 200, 'Admin doctor schedule assignment')

    const doctorLogin = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: doctorEmail, password: doctorPassword },
    })
    assertStatus(doctorLogin, 200, 'Doctor login')
    const doctorCookie = parseCookie(doctorLogin.response, 'DOCTOR')

    const doctorProfile = await request(baseUrl, '/api/doctors/me', { cookie: doctorCookie })
    assertStatus(doctorProfile, 200, 'Doctor profile and schedule access')
    assert.equal(doctorProfile.data.doctor.specialty.id, createdSpecialtyId)
    const weekdaySchedule = doctorProfile.data.doctor.schedules.find((entry) => entry.dayOfWeek === weekday)
    assert.ok(weekdaySchedule, 'Doctor schedule must include the configured weekday.')
    assert.equal(weekdaySchedule.dayOfWeek, weekday)
    assert.equal(weekdaySchedule.slotDurationMinutes, 15)

    const updatedSchedule = await request(
      baseUrl,
      `/api/admin/doctors/${createdDoctorProfileId}/schedule/${weekday}`,
      {
        method: 'PUT',
        cookie: adminCookie,
        body: {
          startTime: '09:00',
          endTime: '17:00',
          breakStart: '12:00',
          breakEnd: '13:00',
          slotDurationMinutes: 20,
        },
      },
    )
    assertStatus(updatedSchedule, 200, 'Admin doctor schedule update')
    assert.equal(updatedSchedule.data.schedule.slotDurationMinutes, 20)
    const restoredSchedule = await request(
      baseUrl,
      `/api/admin/doctors/${createdDoctorProfileId}/schedule/${weekday}`,
      {
        method: 'PUT',
        cookie: adminCookie,
        body: {
          startTime: '09:00',
          endTime: '17:00',
          breakStart: '12:00',
          breakEnd: '13:00',
          slotDurationMinutes: 15,
        },
      },
    )
    assertStatus(restoredSchedule, 200, 'Admin doctor schedule restore')

    const unavailableDoctor = await request(
      baseUrl,
      `/api/admin/doctors/${createdDoctorProfileId}/availability`,
      { method: 'PATCH', cookie: adminCookie, body: { isAvailable: false } },
    )
    assertStatus(unavailableDoctor, 200, 'Admin doctor availability update')
    assert.equal(unavailableDoctor.data.doctor.isAvailable, false)
    const availableDoctor = await request(
      baseUrl,
      `/api/admin/doctors/${createdDoctorProfileId}/availability`,
      { method: 'PATCH', cookie: adminCookie, body: { isAvailable: true } },
    )
    assertStatus(availableDoctor, 200, 'Admin doctor availability restore')
    assert.equal(availableDoctor.data.doctor.isAvailable, true)

    const specialties = await request(baseUrl, '/api/specialties')
    assertStatus(specialties, 200, 'Public specialties fetch')
    assert.ok(specialties.data.specialties.some(({ id }) => id === createdSpecialtyId))

    const availableSlots = await request(
      baseUrl,
      `/api/slots?specialtyId=${createdSpecialtyId}&date=${dateKey}`,
    )
    assertStatus(availableSlots, 200, 'Specialty slot lookup')
    const doctorSlots = availableSlots.data.doctors.find(({ doctorId }) => doctorId === createdDoctorProfileId)
    assert.ok(doctorSlots && doctorSlots.availableSlots.length >= 3, 'At least three future slots must be available.')

    const patient1 = await registerAndLogin(baseUrl, `e2e-patient-one-${suffix}@example.test`, 'PatientOne')
    const patient2 = await registerAndLogin(baseUrl, `e2e-patient-two-${suffix}@example.test`, 'PatientTwo')
    createdUserIds.push(patient1.user.id, patient2.user.id)
    console.log('PASS role login, JWT session cookies, admin doctor create/read/update, and duplicate rejection')

    const patientCannotAccessAdmin = await request(baseUrl, '/api/admin/specialties', {
      cookie: patient1.cookie,
    })
    assertStatus(patientCannotAccessAdmin, 403, 'Patient access to admin-only route')

    const doctorQueueBefore = await request(
      baseUrl,
      `/api/queue/today?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    assertStatus(doctorQueueBefore, 200, 'Doctor queue access')

    for (const [patient, slot] of [
      [patient1, doctorSlots.availableSlots[0]],
      [patient2, doctorSlots.availableSlots[1]],
    ]) {
      const booking = await request(baseUrl, '/api/appointments', {
        method: 'POST',
        cookie: patient.cookie,
        body: {
          specialtyId: createdSpecialtyId,
          doctorId: createdDoctorProfileId,
          appointmentDate: dateKey,
          startTime: slot.startTime,
        },
      })
      assertStatus(booking, 201, 'Patient appointment booking')
      assert.equal(booking.data.appointment.patientId, patient.user.id)
      assert.equal(booking.data.appointment.doctorId, createdDoctorProfileId)
      assert.equal(booking.data.appointment.specialtyId, createdSpecialtyId)
      assert.equal(booking.data.notificationQueued, false)
      createdAppointmentIds.push(booking.data.appointment.id)
    }

    const bookedSlots = await request(
      baseUrl,
      `/api/slots?specialtyId=${createdSpecialtyId}&date=${dateKey}`,
    )
    assertStatus(bookedSlots, 200, 'Slot refresh after booking')
    const refreshedDoctorSlots = bookedSlots.data.doctors.find(
      ({ doctorId }) => doctorId === createdDoctorProfileId,
    )
    assert.ok(
      !refreshedDoctorSlots.availableSlots.some(
        ({ startTime }) => startTime === doctorSlots.availableSlots[0].startTime,
      ),
      'A booked slot must no longer be selectable.',
    )

    const patientAppointments = await request(
      baseUrl,
      `/api/appointments?date=${dateKey}`,
      { cookie: patient1.cookie },
    )
    assertStatus(patientAppointments, 200, 'Patient appointment data fetch')
    assert.equal(patientAppointments.data.appointments.length, 1)
    assert.equal(patientAppointments.data.appointments[0].status, 'CONFIRMED')
    assert.equal(patientAppointments.data.appointments[0].tokenNumber, 1)
    assert.equal(patientAppointments.data.appointments[0].patient.id, patient1.user.id)
    assert.equal(patientAppointments.data.appointments[0].doctor.id, createdDoctorProfileId)
    assert.equal(patientAppointments.data.appointments[0].specialty.id, createdSpecialtyId)

    const doctorAppointments = await request(
      baseUrl,
      `/api/appointments?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    assertStatus(doctorAppointments, 200, 'Doctor appointment data fetch')
    assert.equal(doctorAppointments.data.appointments.length, 2)
    assert.deepEqual(doctorAppointments.data.appointments.map(({ tokenNumber }) => tokenNumber), [1, 2])

    for (const appointmentId of createdAppointmentIds) {
      const status = await request(baseUrl, `/api/appointments/${appointmentId}/status`, {
        method: 'PATCH',
        cookie: doctorCookie,
        body: { status: 'IN_QUEUE' },
      })
      assertStatus(status, 200, 'Doctor check-in transition')
    }

    const queueWithWaits = await request(
      baseUrl,
      `/api/queue/today?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    assertStatus(queueWithWaits, 200, 'Doctor live queue')
    assert.equal(queueWithWaits.data.queue.length, 2)
    assert.deepEqual(queueWithWaits.data.queue.map(({ tokenNumber }) => tokenNumber), [1, 2])

    const waitingAppointments = await request(
      baseUrl,
      `/api/appointments?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    const secondEstimatedStart = Date.parse(
      waitingAppointments.data.appointments.find(({ tokenNumber }) => tokenNumber === 2).estimatedStartTime,
    )
    assert.ok(Number.isFinite(secondEstimatedStart), 'Queue wait estimates must be persisted.')

    const consultation = await request(
      baseUrl,
      `/api/appointments/${createdAppointmentIds[0]}/status`,
      {
        method: 'PATCH',
        cookie: doctorCookie,
        body: { status: 'IN_CONSULTATION' },
      },
    )
    assertStatus(consultation, 200, 'Doctor consultation transition')
    assert.equal(consultation.data.appointment.status, 'IN_CONSULTATION')

    const updatedWaits = await request(
      baseUrl,
      `/api/appointments?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    const updatedSecondEstimate = Date.parse(
      updatedWaits.data.appointments.find(({ tokenNumber }) => tokenNumber === 2).estimatedStartTime,
    )
    // Future-session invariant: moving tomorrow's token #1 to IN_CONSULTATION must preserve tomorrow's
    // session start anchoring (it must NOT falsely jump tomorrow's #2 wait back to today).
    const scheduledDayStartMs = Date.parse(`${dateKey}T00:00:00.000Z`)
    assert.ok(
      updatedSecondEstimate >= scheduledDayStartMs,
      'Tomorrow session ETA must remain anchored to tomorrow and never start a future session early.',
    )

    const completion = await request(baseUrl, '/api/doctor/records', {
      method: 'POST',
      cookie: doctorCookie,
      body: {
        appointmentId: createdAppointmentIds[0],
        symptoms: 'Intermittent headache',
        diagnosis: 'Tension headache',
        prescriptions: 'Hydration and rest',
        notes: 'Stable at discharge.',
        followUpDate: dateKey,
      },
    })
    assertStatus(completion, 201, 'Doctor visit record and completion')
    assert.equal(completion.data.appointment.status, 'COMPLETED')
    assert.equal(completion.data.record.patientId, patient1.user.id)
    assert.equal(completion.data.record.diagnosis, 'Tension headache')
    assert.equal(completion.data.record.followUpDate.slice(0, 10), dateKey)
    assert.equal(completion.data.returningPatient, false)

    const queueAfterCompletion = await request(
      baseUrl,
      `/api/queue/today?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    assertStatus(queueAfterCompletion, 200, 'Queue refresh after completion')
    assert.equal(queueAfterCompletion.data.queue.length, 1)
    assert.equal(queueAfterCompletion.data.queue[0].tokenNumber, 2)

    const afterCompletionAppts = await request(
      baseUrl,
      `/api/appointments?date=${dateKey}`,
      { cookie: doctorCookie },
    )
    const afterCompletionSecondEstimate = Date.parse(
      afterCompletionAppts.data.appointments.find(({ tokenNumber }) => tokenNumber === 2).estimatedStartTime,
    )
    const queueSecondEstimate = Date.parse(queueAfterCompletion.data.queue[0].estimatedStartTime)
    assert.equal(
      afterCompletionSecondEstimate,
      queueSecondEstimate,
      'Queue API and appointments API must return identical server-derived ETA.',
    )
    assert.ok(
      afterCompletionSecondEstimate >= scheduledDayStartMs,
      'Tomorrow scheduled #2 slot must stay anchored to its future appointment day even after #1 completes.',
    )

    // Same-day active ONLINE session ETA progression check: when #1 finishes early, #2 estimate drops strictly earlier
    const todayDateKey = getClinicDateKey(new Date(), process.env.CLINIC_TIME_ZONE)
    const todayOnline = await request(baseUrl, '/api/doctor/session/status', {
      method: 'POST',
      cookie: doctorCookie,
      body: { status: 'ONLINE' },
    })
    assertStatus(todayOnline, 200, 'Doctor same-day session ONLINE')

    const sameDayWalkIn1 = await request(baseUrl, '/api/reception/bookings', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        patientUserId: patient1.user.id,
        specialtyId: createdSpecialtyId,
        doctorId: createdDoctorProfileId,
        appointmentDate: todayDateKey,
        source: 'WALKIN',
        walkInMode: 'WALKIN_QUEUE',
        paymentMethod: 'CASH',
      },
    })
    assertStatus(sameDayWalkIn1, 201, 'Same-day walk-in #1')
    createdAppointmentIds.push(sameDayWalkIn1.data.appointment.id)

    const sameDayWalkIn2 = await request(baseUrl, '/api/reception/bookings', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        patientUserId: patient2.user.id,
        specialtyId: createdSpecialtyId,
        doctorId: createdDoctorProfileId,
        appointmentDate: todayDateKey,
        source: 'WALKIN',
        walkInMode: 'WALKIN_QUEUE',
        paymentMethod: 'CASH',
      },
    })
    assertStatus(sameDayWalkIn2, 201, 'Same-day walk-in #2')
    createdAppointmentIds.push(sameDayWalkIn2.data.appointment.id)

    for (const apptId of [sameDayWalkIn1.data.appointment.id, sameDayWalkIn2.data.appointment.id]) {
      const checkIn = await request(baseUrl, `/api/appointments/${apptId}/status`, {
        method: 'PATCH',
        cookie: doctorCookie,
        body: { status: 'IN_QUEUE' },
      })
      assertStatus(checkIn, 200, 'Same-day check-in')
    }

    const sameDayBeforeRes = await request(baseUrl, `/api/queue/today?date=${todayDateKey}`, { cookie: doctorCookie })
    const sameDaySecondBefore = Date.parse(
      sameDayBeforeRes.data.queue.find((entry) => entry.id === sameDayWalkIn2.data.appointment.id).estimatedStartTime,
    )
    assertStatus(
      await request(baseUrl, `/api/appointments/${sameDayWalkIn1.data.appointment.id}/status`, {
        method: 'PATCH',
        cookie: doctorCookie,
        body: { status: 'IN_CONSULTATION' },
      }),
      200,
      'Same-day #1 IN_CONSULTATION',
    )
    assertStatus(
      await request(baseUrl, `/api/appointments/${sameDayWalkIn1.data.appointment.id}/status`, {
        method: 'PATCH',
        cookie: doctorCookie,
        body: { status: 'COMPLETED' },
      }),
      200,
      'Same-day #1 COMPLETED',
    )
    const sameDayAfterRes = await request(baseUrl, `/api/queue/today?date=${todayDateKey}`, { cookie: doctorCookie })
    const sameDaySecondAfter = Date.parse(
      sameDayAfterRes.data.queue.find((entry) => entry.id === sameDayWalkIn2.data.appointment.id).estimatedStartTime,
    )
    assert.ok(
      sameDaySecondAfter < sameDaySecondBefore,
      'Same-day #2 estimatedStartTime must drop strictly earlier once active #1 consultation completes.',
    )

    const returningVisit = await request(baseUrl, '/api/appointments', {
      method: 'POST',
      cookie: patient1.cookie,
      body: {
        specialtyId: createdSpecialtyId,
        doctorId: createdDoctorProfileId,
        appointmentDate: dateKey,
        startTime: doctorSlots.availableSlots[2].startTime,
      },
    })
    assertStatus(returningVisit, 201, 'Returning patient follow-up booking')
    createdAppointmentIds.push(returningVisit.data.appointment.id)

    for (const status of ['IN_QUEUE', 'IN_CONSULTATION']) {
      const transition = await request(
        baseUrl,
        `/api/appointments/${returningVisit.data.appointment.id}/status`,
        { method: 'PATCH', cookie: doctorCookie, body: { status } },
      )
      assertStatus(transition, 200, `Doctor ${status} transition for returning visit`)
    }

    const returningRecord = await request(baseUrl, '/api/doctor/records', {
      method: 'POST',
      cookie: doctorCookie,
      body: {
        appointmentId: returningVisit.data.appointment.id,
        symptoms: 'Headache recurring',
        diagnosis: 'Follow-up review',
        prescriptions: '=HYPERLINK("https://example.test")',
      },
    })
    assertStatus(returningRecord, 201, 'Returning patient visit record')
    assert.equal(returningRecord.data.returningPatient, true)

    const medicalHistory = await request(
      baseUrl,
      `/api/doctor/patient-history/${patient1.user.id}`,
      { cookie: doctorCookie },
    )
    assertStatus(medicalHistory, 200, 'Doctor patient history')
    assert.equal(medicalHistory.data.records.length, 2)
    assert.equal(medicalHistory.data.records[0].diagnosis, 'Follow-up review')

    const patientHistoryDenied = await request(
      baseUrl,
      `/api/doctor/patient-history/${patient1.user.id}`,
      { cookie: patient1.cookie },
    )
    assertStatus(patientHistoryDenied, 403, 'Patient access to doctor-only medical history')

    const exportResponse = await fetch(`${baseUrl}/api/doctor/export`, {
      headers: { Cookie: doctorCookie },
    })
    const exportedCsv = await exportResponse.text()
    assert.equal(exportResponse.status, 200, `Doctor record export returned ${exportResponse.status}.`)
    assert.match(exportResponse.headers.get('content-type'), /text\/csv/)
    assert.match(exportResponse.headers.get('content-disposition'), /attachment;.*\.csv/)
    assert.match(exportedCsv, /"visit_date","patient_name"/)
    assert.match(exportedCsv, /PatientOne/)
    assert.match(exportedCsv, /"'=HYPERLINK/)

    const adminDoctors = await request(baseUrl, '/api/admin/users?role=DOCTOR', {
      cookie: adminCookie,
    })
    assertStatus(adminDoctors, 200, 'Admin doctor and queue summary')
    const onboardedDoctor = adminDoctors.data.users.find(({ id }) => id === doctorOnboarding.data.user.id)
    assert.ok(onboardedDoctor)
    assert.equal(adminDoctors.data.users.filter(({ email }) => email === doctorEmail).length, 1)
    assert.equal(onboardedDoctor.doctorProfile.specialty.id, createdSpecialtyId)
    assert.equal(typeof onboardedDoctor.doctorProfile.currentQueue.inQueue, 'number')

    const analytics = await request(baseUrl, '/api/admin/analytics', { cookie: adminCookie })
    assertStatus(analytics, 200, 'Admin analytics access')
    assert.ok(analytics.data.activeSpecialties >= 1)

    console.log('PASS slot availability, patient booking, token assignment, and patient data isolation')
    console.log('PASS doctor queue access, status transitions, wait-time persistence, and admin analytics')
    console.log('PASS visit records, returning-patient alerts, doctor-scoped history, and safe CSV export')
    console.log('SKIP WhatsApp delivery: provider credentials are intentionally disabled; no external messages were sent')
  } finally {
    await closeServer(server)

    if (prisma) {
      if (createdAppointmentIds.length || createdDoctorProfileId || createdUserIds.length || createdSpecialtyId) {
        await prisma.$transaction(async (transaction) => {
          if (createdAppointmentIds.length) {
            await transaction.appointment.deleteMany({ where: { id: { in: createdAppointmentIds } } })
          }
          if (createdDoctorProfileId) {
            await transaction.doctorProfile.deleteMany({ where: { id: createdDoctorProfileId } })
          }
          if (createdUserIds.length) {
            await transaction.user.deleteMany({ where: { id: { in: createdUserIds } } })
          }
          if (createdSpecialtyId) {
            await transaction.specialty.deleteMany({ where: { id: createdSpecialtyId } })
          }
        })
      }

      await prisma.$disconnect()
    }

    if (dockerDatabaseStarted) {
      compose(['stop', 'db-e2e'])
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
