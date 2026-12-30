import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  AppointmentStatus,
  BookingSource,
  PaymentStatus,
  UserRole,
  type PrismaClient,
} from './generated/prisma/client.js'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { recordAuditLog, resolveClinicPolicy } from './audit.js'
import { authenticate, authorize, requireAuthUser } from './auth.js'
import { createConfirmedAppointment } from './booking.js'
import { DEFAULT_CLINIC_ID } from './config.js'
import { verifyAppointmentPaymentByStaff } from './payments.js'
import { computeDoctorQueueProjection, recalculateQueue } from './queue.js'
import { sanitizePlainText } from './security.js'
import { appointmentDateValue } from './slots.js'
import { formatClinicTime, getClinicDateKey } from './time.js'

const phoneOptionalSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'Use international phone format (e.g. +919876543210).').optional(),
)

const createMinimalPatientSchema = z.object({
  fullName: z.string().trim().min(2).max(160),
  contactPhone: phoneOptionalSchema,
  gender: z.string().trim().min(1).max(30).optional(),
  age: z.number().int().min(0).max(120).optional(),
  isAdult: z.boolean().optional().default(true),
  notes: z.string().trim().max(400).optional(),
})

const deskBookingSchema = z.object({
  patientProfileId: z.string().uuid().optional(),
  patientUserId: z.string().uuid().optional(),
  fullName: z.string().trim().min(2).max(160).optional(),
  contactPhone: phoneOptionalSchema,
  gender: z.string().trim().min(1).max(30).optional(),
  age: z.number().int().min(0).max(120).optional(),
  specialtyId: z.string().uuid(),
  doctorId: z.string().uuid(),
  appointmentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().datetime({ offset: true }).optional(),
  source: z.enum(['WALKIN', 'PHONE']).default('WALKIN'),
  walkInMode: z.enum(['RESERVED_SLOT', 'WALKIN_QUEUE']).optional(),
  paymentMethod: z.enum(['CASH', 'PAY_AT_CLINIC', 'WAIVED', 'RAZORPAY']).default('CASH'),
  isEmergency: z.boolean().optional(),
  healthIssue: z.string().trim().max(1000).optional(),
  paymentReference: z.string().trim().max(80).optional(),
  waiverReason: z.string().trim().max(280).optional(),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
})

const outageReplaySchema = z.object({
  items: z.array(z.object({
    localTempRef: z.string().trim().min(4).max(120),
    actionType: z.enum(['WALKIN_BOOKING', 'CHECK_IN', 'CASH_PAYMENT']),
    appointmentId: z.string().uuid().optional(),
    doctorId: z.string().uuid().optional(),
    specialtyId: z.string().uuid().optional(),
    appointmentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    fullName: z.string().trim().max(160).optional(),
    contactPhone: phoneOptionalSchema,
    gender: z.string().trim().max(30).optional(),
    age: z.number().int().min(0).max(120).optional(),
    paymentMethod: z.enum(['CASH', 'PAY_AT_CLINIC', 'WAIVED']).optional(),
    recordedAt: z.string().optional(),
  })).min(1).max(50),
})

async function ensureMinimalPatientIdentity(
  prisma: PrismaClient,
  clinicId: string,
  {
    patientProfileId,
    patientUserId,
    fullName,
    contactPhone,
    gender,
    age,
  }: {
    patientProfileId?: string
    patientUserId?: string
    fullName?: string
    contactPhone?: string
    gender?: string
    age?: number
  },
) {
  if (patientProfileId && typeof (prisma as { patientProfile?: { findFirst?: unknown } }).patientProfile?.findFirst === 'function') {
    const profile = await prisma.patientProfile.findFirst({
      where: { id: patientProfileId, clinicId },
    })
    if (!profile) return { error: 'Patient profile not found in this clinic.' as const }
    if (profile.accountUserId) {
      return { userId: profile.accountUserId, patientProfileId: profile.id, profile }
    }
    // Ensure lightweight shadow User exists for relational appointment integrity while keeping identity distinct!
    const syntheticEmail = `walkin.${profile.id.slice(0, 12)}@patients.carepoint.local`
    const parts = profile.fullName.trim().split(/\s+/)
    const passwordHash = await bcrypt.hash(randomBytes(24).toString('hex'), 8)
    const user = await prisma.user.create({
      data: {
        clinicId,
        email: syntheticEmail,
        passwordHash,
        firstName: parts[0]?.slice(0, 80) || 'Walk-in',
        lastName: (parts.slice(1).join(' ') || 'Patient').slice(0, 80),
        role: UserRole.PATIENT,
        whatsappConsent: false,
      },
      select: { id: true },
    })
    await prisma.patientProfile.update({
      where: { id: profile.id },
      data: { accountUserId: user.id },
    }).catch(() => undefined)
    return { userId: user.id, patientProfileId: profile.id, profile }
  }

  if (patientUserId) {
    const user = await prisma.user.findUnique({ where: { id: patientUserId }, select: { id: true, clinicId: true } })
    if (!user) return { error: 'Patient account not found.' as const }
    if (user.clinicId && user.clinicId !== clinicId) {
      return { error: 'Patient account does not belong to this clinic.' as const }
    }
    return { userId: user.id, patientProfileId: null, profile: null }
  }

  if (!fullName || fullName.trim().length < 2) {
    return { error: 'Select an existing patient profile or provide patient fullName.' as const }
  }

  const parts = fullName.trim().split(/\s+/)
  const firstName = parts[0].slice(0, 80)
  const lastName = (parts.slice(1).join(' ') || 'Walk-in').slice(0, 80)
  const passwordHash = await bcrypt.hash(randomBytes(24).toString('hex'), 8)
  const uid = randomUUID().slice(0, 10)
  const user = await prisma.user.create({
    data: {
      clinicId,
      email: `desk.${uid}@patients.carepoint.local`,
      passwordHash,
      firstName,
      lastName,
      role: UserRole.PATIENT,
      whatsappConsent: false,
    },
    select: { id: true },
  })

  let createdProfileId: string | null = null
  if (typeof (prisma as { patientProfile?: { create?: unknown } }).patientProfile?.create === 'function') {
    const profile = await prisma.patientProfile.create({
      data: {
        clinicId,
        accountUserId: user.id,
        fullName: sanitizePlainText(fullName, 160),
        contactPhone: contactPhone ?? null,
        gender: gender ?? null,
        age: age ?? null,
      },
      select: { id: true },
    }).catch(() => null)
    createdProfileId = profile?.id ?? null
  }

  return { userId: user.id, patientProfileId: createdProfileId, profile: null }
}

export function createReceptionRouter(prisma: PrismaClient) {
  const router = Router()
  router.use(authenticate, authorize(UserRole.STAFF, UserRole.ADMIN))

  // Search minimal distinct patient identities by name or phone (shared phone NEVER merges identities!)
  router.get('/patients/search', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const q = typeof request.query.q === 'string' ? sanitizePlainText(request.query.q, 80) : ''
    if (!q || q.length < 2) {
      response.json({ profiles: [] })
      return
    }

    const digits = q.replace(/\D/g, '')
    const clinicId = authUser.clinicId || DEFAULT_CLINIC_ID

    const [profiles, users] = await Promise.all([
      typeof (prisma as { patientProfile?: { findMany?: unknown } }).patientProfile?.findMany === 'function'
        ? prisma.patientProfile.findMany({
          where: {
            clinicId,
            OR: [
              { fullName: { contains: q, mode: 'insensitive' } },
              ...(digits.length >= 4 ? [{ contactPhone: { contains: digits } }] : []),
            ],
          },
          orderBy: { createdAt: 'desc' },
          take: 20,
        }).catch(() => [])
        : Promise.resolve([]),
      prisma.user.findMany({
        where: {
          clinicId,
          role: UserRole.PATIENT,
          OR: [
            { firstName: { contains: q, mode: 'insensitive' } },
            { lastName: { contains: q, mode: 'insensitive' } },
            ...(digits.length >= 4 ? [{ phone: { contains: digits } }] : []),
          ],
        },
        select: { id: true, firstName: true, lastName: true, phone: true },
        take: 15,
      }).catch(() => []),
    ])

    response.json({
      profiles: profiles.map((p) => ({
        id: p.id,
        accountUserId: p.accountUserId,
        fullName: p.fullName,
        contactPhone: p.contactPhone,
        gender: p.gender,
        age: p.age,
        source: 'PATIENT_PROFILE',
      })),
      accounts: users.map((u) => ({
        userId: u.id,
        fullName: `${u.firstName} ${u.lastName}`.trim(),
        phone: u.phone,
        source: 'USER_ACCOUNT',
      })),
    })
  })

  // Create minimal walk-in/phone patient profile without requiring email or smartphone
  router.post('/patients', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsed = createMinimalPatientSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid patient profile details.' })
      return
    }

    const clinicId = authUser.clinicId || DEFAULT_CLINIC_ID
    const resolved = await ensureMinimalPatientIdentity(prisma, clinicId, {
      fullName: parsed.data.fullName,
      contactPhone: parsed.data.contactPhone,
      gender: parsed.data.gender,
      age: parsed.data.age,
    })
    if ('error' in resolved) {
      response.status(400).json({ error: resolved.error })
      return
    }

    await recordAuditLog(prisma, {
      clinicId,
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'RECEPTION_PATIENT_CREATED',
      resourceType: 'PatientProfile',
      resourceId: resolved.patientProfileId ?? resolved.userId,
      summary: 'Staff registered minimal walk-in/phone patient identity.',
    })

    response.status(201).json({
      patient: {
        userId: resolved.userId,
        patientProfileId: resolved.patientProfileId,
        fullName: parsed.data.fullName,
        contactPhone: parsed.data.contactPhone ?? null,
        gender: parsed.data.gender ?? null,
        age: parsed.data.age ?? null,
      },
    })
  })

  // Reception-assisted Walk-in or Phone booking using the ONE authoritative booking service
  router.post('/bookings', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsed = deskBookingSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid desk booking payload.' })
      return
    }

    if (parsed.data.isEmergency) {
      response.status(400).json({
        error: 'Paid/priority emergency intake is disabled. Direct patients immediately to call 108 / 112 or report to the Carepoint Emergency / Triage Desk — emergency care never requires online payment or a paid queue token.',
        emergencyCare: { helpline: '108 / 112', paymentRequired: false, automatedTriage: false },
      })
      return
    }

    const clinicId = authUser.clinicId || DEFAULT_CLINIC_ID
    const policy = await resolveClinicPolicy(prisma, clinicId)
    const timeZone = policy.timeZone

    const identity = await ensureMinimalPatientIdentity(prisma, clinicId, {
      patientProfileId: parsed.data.patientProfileId,
      patientUserId: parsed.data.patientUserId,
      fullName: parsed.data.fullName,
      contactPhone: parsed.data.contactPhone,
      gender: parsed.data.gender,
      age: parsed.data.age,
    })
    if ('error' in identity) {
      response.status(400).json({ error: identity.error })
      return
    }

    const requestedStart = parsed.data.startTime ? new Date(parsed.data.startTime) : new Date()
    const isConfirmedAtDesk = parsed.data.paymentMethod !== 'RAZORPAY'
    const source = parsed.data.source === 'PHONE' ? BookingSource.PHONE : BookingSource.WALKIN
    const explicitSlotRequested = parsed.data.walkInMode === 'WALKIN_QUEUE'
      ? false
      : (source === BookingSource.PHONE ? true : Boolean(parsed.data.startTime))

    const booking = await createConfirmedAppointment(prisma, {
      clinicId,
      patientId: identity.userId,
      patientProfileId: identity.patientProfileId,
      doctorId: parsed.data.doctorId,
      specialtyId: parsed.data.specialtyId,
      appointmentDate: parsed.data.appointmentDate,
      requestedStart,
      timeZone,
      status: isConfirmedAtDesk ? AppointmentStatus.CONFIRMED : AppointmentStatus.PENDING,
      source,
      explicitSlotRequested,
      idempotencyKey: parsed.data.idempotencyKey ?? null,
      isEmergency: false,
      patientGender: parsed.data.gender ?? null,
      patientAge: parsed.data.age ?? null,
      patientMobile: parsed.data.contactPhone ?? null,
      healthIssue: parsed.data.healthIssue ?? null,
      actorUserId: authUser.id,
      actorRole: authUser.role,
    })

    if ('error' in booking || !('appointment' in booking) || !booking.appointment) {
      response.status(409).json({ error: ('error' in booking ? booking.error : null) ?? 'Unable to create desk booking.' })
      return
    }

    let paymentResult = null
    if (!booking.reused && parsed.data.paymentMethod !== 'RAZORPAY') {
      paymentResult = await verifyAppointmentPaymentByStaff(prisma, {
        appointmentId: booking.appointment.id,
        method: parsed.data.paymentMethod,
        providerReference: parsed.data.paymentReference,
        recordedByUserId: authUser.id,
        reason: parsed.data.waiverReason,
        callerClinicId: clinicId,
      })
    }

    const apptDateValue = appointmentDateValue(parsed.data.appointmentDate)
    await prisma.$transaction(async (tx) => {
      await recalculateQueue(tx, parsed.data.doctorId, apptDateValue, new Date())
    }).catch(() => undefined)

    const finalAppointment = (paymentResult && 'appointment' in paymentResult && paymentResult.appointment)
      ? paymentResult.appointment
      : booking.appointment

    response.status(booking.reused ? 200 : 201).json({
      reused: Boolean(booking.reused),
      appointment: finalAppointment,
      payment: (paymentResult && 'payment' in paymentResult) ? paymentResult.payment : null,
      timeZone,
    })
  })

  // Record cash / pay-at-clinic / waiver on an existing appointment
  router.post('/payments/:appointmentId/collect', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    const parsedBody = z.object({
      method: z.enum(['CASH', 'PAY_AT_CLINIC', 'WAIVED', 'CLINIC_DESK']).default('CASH'),
      providerReference: z.string().trim().max(80).optional(),
      reason: z.string().trim().max(280).optional(),
    }).safeParse(request.body ?? {})

    if (!parsedId.success || !parsedBody.success) {
      response.status(400).json({ error: 'Invalid appointment id or payment collection payload.' })
      return
    }

    const result = await verifyAppointmentPaymentByStaff(prisma, {
      appointmentId: parsedId.data,
      method: parsedBody.data.method,
      providerReference: parsedBody.data.providerReference,
      recordedByUserId: authUser.id,
      reason: parsedBody.data.reason,
      callerClinicId: authUser.clinicId || DEFAULT_CLINIC_ID,
    })
    if ('error' in result) {
      response.status(result.statusCode ?? 400).json({ error: result.error })
      return
    }
    response.json(result)
  })

  // Authorized cash/waiver reversal with mandatory audit reason
  router.post('/payments/:paymentId/reverse', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.paymentId)
    const parsedBody = z.object({ reason: z.string().trim().min(3).max(290) }).safeParse(request.body ?? {})

    if (!parsedId.success || !parsedBody.success) {
      response.status(400).json({ error: 'Valid paymentId and reversal reason (min 3 chars) are required.' })
      return
    }

    const existing = await prisma.payment.findUnique({ where: { id: parsedId.data } })
    if (!existing) {
      response.status(404).json({ error: 'Payment record not found.' })
      return
    }
    const callerClinicId = authUser.clinicId || DEFAULT_CLINIC_ID
    const payClinicId = (existing as { clinicId?: string }).clinicId
    if (payClinicId && payClinicId !== callerClinicId) {
      response.status(403).json({ error: 'Payment record does not belong to your clinic.' })
      return
    }

    if (
      existing.status !== PaymentStatus.CASH_COLLECTED
      && existing.status !== PaymentStatus.WAIVED
      && existing.status !== PaymentStatus.PAY_AT_CLINIC
    ) {
      response.status(409).json({ error: 'Only desk cash/waiver/pay-at-clinic entries can be reversed directly; online payments must use Razorpay Refund.' })
      return
    }

    const now = new Date()
    const cleanReason = sanitizePlainText(parsedBody.data.reason, 290)
    const updated = await prisma.$transaction(async (tx) => {
      const rev = await tx.payment.update({
        where: { id: existing.id },
        data: {
          status: PaymentStatus.EXPIRED,
          reversedAt: now,
          reversedByUserId: authUser.id,
          reversalReason: cleanReason,
        },
      })
      await tx.appointment.update({
        where: { id: existing.appointmentId },
        data: { paymentStatus: PaymentStatus.PENDING },
      })
      await recordAuditLog(tx, {
        clinicId: existing.clinicId ?? DEFAULT_CLINIC_ID,
        actorUserId: authUser.id,
        actorRole: authUser.role,
        action: 'DESK_PAYMENT_REVERSED',
        resourceType: 'Payment',
        resourceId: existing.id,
        summary: `Reversed ${existing.paymentMethod} entry: ${cleanReason}`,
      })
      return rev
    })

    response.json({ reversed: true, payment: updated })
  })

  // Idempotent reprint-safe receipt & token summary for reception desk
  router.get('/receipt/:appointmentId', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const clinicId = authUser.clinicId || DEFAULT_CLINIC_ID
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }

    const appt = await prisma.appointment.findUnique({
      where: { id: parsedId.data },
      select: {
        id: true,
        clinicId: true,
        tokenNumber: true,
        appointmentDate: true,
        startTime: true,
        status: true,
        source: true,
        isEmergency: true,
        consultationFeePaise: true,
        paymentStatus: true,
        patient: { select: { firstName: true, lastName: true } },
        dependant: { select: { fullName: true } },
        doctor: {
          select: {
            user: { select: { firstName: true, lastName: true } },
            specialty: { select: { name: true } },
          },
        },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    })
    if (!appt) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }
    const apptClinicId = (appt as { clinicId?: string }).clinicId
    if (apptClinicId && apptClinicId !== clinicId) {
      response.status(403).json({ error: 'Appointment belongs to a different clinic.' })
      return
    }
    const payment = appt.payments?.[0] ?? null
    const timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'

    response.json({
      reprint: true,
      receipt: {
        receiptNumber: payment?.receiptNumber ?? `RCPT-${appt.id.slice(0, 8).toUpperCase()}`,
        appointmentId: appt.id,
        tokenNumber: appt.tokenNumber,
        patientName: appt.dependant?.fullName || `${appt.patient.firstName} ${appt.patient.lastName}`.trim(),
        doctorName: `Dr. ${appt.doctor.user.firstName} ${appt.doctor.user.lastName}`,
        specialty: appt.doctor.specialty?.name ?? 'General OP',
        appointmentDate: appt.appointmentDate.toISOString().slice(0, 10),
        slotTime: formatClinicTime(appt.startTime, timeZone),
        source: appt.source,
        appointmentStatus: appt.status,
        paymentStatus: payment?.status ?? appt.paymentStatus ?? 'PENDING',
        paymentMethod: payment?.paymentMethod ?? 'ONLINE',
        amountPaise: payment?.amountPaise ?? appt.consultationFeePaise ?? 0,
        transactionId: payment?.transactionId ?? null,
        paidAt: payment?.paidAt ?? null,
      },
    })
  })

  // Step 11: Paper-first outage roster sheet (no diagnosis/clinical notes, current-day active tokens)
  router.get('/outage-sheet', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const clinicId = authUser.clinicId || DEFAULT_CLINIC_ID
    const policy = await resolveClinicPolicy(prisma, clinicId)
    const dateKey = typeof request.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.query.date)
      ? request.query.date
      : getClinicDateKey(new Date(), policy.timeZone)
    const dateVal = appointmentDateValue(dateKey)

    const rows = await prisma.appointment.findMany({
      where: {
        clinicId,
        appointmentDate: dateVal,
        status: { in: [AppointmentStatus.CONFIRMED, AppointmentStatus.IN_QUEUE, AppointmentStatus.IN_CONSULTATION, AppointmentStatus.SKIPPED] },
      },
      select: {
        id: true,
        tokenNumber: true,
        startTime: true,
        status: true,
        source: true,
        paymentStatus: true,
        isEmergency: true,
        patient: { select: { firstName: true, lastName: true } },
        dependant: { select: { fullName: true } },
        doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
      orderBy: [{ doctorId: 'asc' }, { tokenNumber: 'asc' }, { startTime: 'asc' }],
    })

    const projections = new Map<string, Awaited<ReturnType<typeof computeDoctorQueueProjection>>>()
    const uniqueDoctorIds = Array.from(new Set(rows.map((r) => r.doctor.id)))
    for (const dId of uniqueDoctorIds) {
      const proj = await computeDoctorQueueProjection(prisma, dId, dateVal, new Date(), policy.timeZone).catch(() => null)
      if (proj) projections.set(dId, proj)
    }

    response.json({
      generatedAt: new Date().toISOString(),
      clinicName: policy.name,
      date: dateKey,
      timeZone: policy.timeZone,
      roster: rows.map((row) => {
        const proj = projections.get(row.doctor.id)?.entriesById.get(row.id)
        return {
          appointmentId: row.id,
          tokenNumber: row.tokenNumber,
          patientName: row.dependant?.fullName || `${row.patient.firstName} ${row.patient.lastName}`.trim(),
          doctorName: `Dr. ${row.doctor.user.firstName} ${row.doctor.user.lastName}`,
          specialty: row.specialty.name,
          slotTime: formatClinicTime(row.startTime, policy.timeZone),
          queuePosition: proj?.queuePosition ?? null,
          status: row.status,
          source: row.source,
          paymentStatus: row.paymentStatus ?? 'PENDING',
          isEmergency: row.isEmergency,
        }
      }),
    })
  })

  // Step 11: Outage safe replay & conflict reconciliation
  router.post('/outage-replay', async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsed = outageReplaySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid outage replay payload.' })
      return
    }

    const clinicId = authUser.clinicId || DEFAULT_CLINIC_ID
    const policy = await resolveClinicPolicy(prisma, clinicId)
    const results: Array<{ localTempRef: string; status: string; appointmentId?: string | null; tokenNumber?: number | null; detail?: string }> = []

    for (const item of parsed.data.items) {
      // Idempotency guard via OfflineOutageBatch table
      if (typeof (prisma as { offlineOutageBatch?: { findUnique?: unknown } }).offlineOutageBatch?.findUnique === 'function') {
        const existingBatch = await prisma.offlineOutageBatch.findUnique({ where: { localTempRef: item.localTempRef } }).catch(() => null)
        if (existingBatch) {
          results.push({
            localTempRef: item.localTempRef,
            status: 'IDEMPOTENT_ALREADY_SYNCED',
            appointmentId: existingBatch.resolvedAppointmentId,
            detail: existingBatch.conflictDetail ?? 'Previously synced',
          })
          continue
        }
      }

      if (item.actionType === 'WALKIN_BOOKING') {
        if (!item.doctorId || !item.specialtyId || !item.fullName) {
          results.push({ localTempRef: item.localTempRef, status: 'REJECTED', detail: 'Missing doctorId, specialtyId, or fullName.' })
          continue
        }
        const identity = await ensureMinimalPatientIdentity(prisma, clinicId, {
          fullName: item.fullName,
          contactPhone: item.contactPhone,
          gender: item.gender,
          age: item.age,
        })
        if ('error' in identity) {
          results.push({ localTempRef: item.localTempRef, status: 'CONFLICT', detail: identity.error })
          continue
        }
        const dateKey = item.appointmentDate || getClinicDateKey(new Date(), policy.timeZone)
        let booking: Awaited<ReturnType<typeof createConfirmedAppointment>> | { error: string }
        try {
          booking = await createConfirmedAppointment(prisma, {
            clinicId,
            patientId: identity.userId,
            patientProfileId: identity.patientProfileId,
            doctorId: item.doctorId,
            specialtyId: item.specialtyId,
            appointmentDate: dateKey,
            requestedStart: item.recordedAt ? new Date(item.recordedAt) : new Date(),
            timeZone: policy.timeZone,
            status: AppointmentStatus.CONFIRMED,
            source: BookingSource.WALKIN,
            explicitSlotRequested: Boolean(item.recordedAt),
            idempotencyKey: `outage_${item.localTempRef}`,
            patientGender: item.gender ?? null,
            patientAge: item.age ?? null,
            patientMobile: item.contactPhone ?? null,
            actorUserId: authUser.id,
            actorRole: authUser.role,
          })
        } catch (err) {
          const code = (err as { code?: string } | null)?.code
          booking = { error: code === 'P2002' ? 'Slot or reference already booked on server.' : 'Failed to replay booking.' }
        }
        if ('error' in booking || !('appointment' in booking) || !booking.appointment) {
          const detailMsg = ('error' in booking ? booking.error : null) ?? 'Unable to create walk-in booking.'
          await prisma.offlineOutageBatch?.create?.({
            data: {
              clinicId,
              staffUserId: authUser.id,
              localTempRef: item.localTempRef,
              actionType: item.actionType,
              payload: item as unknown as Record<string, never>,
              status: 'CONFLICT',
              conflictDetail: detailMsg,
            },
          }).catch(() => undefined)
          results.push({ localTempRef: item.localTempRef, status: 'CONFLICT', detail: detailMsg })
          continue
        }

        if (item.paymentMethod) {
          await verifyAppointmentPaymentByStaff(prisma, {
            appointmentId: booking.appointment.id,
            method: item.paymentMethod,
            recordedByUserId: authUser.id,
            reason: `Offline outage recovery (${item.localTempRef})`,
          }).catch(() => undefined)
        }

        await prisma.offlineOutageBatch?.create?.({
          data: {
            clinicId,
            staffUserId: authUser.id,
            localTempRef: item.localTempRef,
            actionType: item.actionType,
            payload: item as unknown as Record<string, never>,
            status: 'SYNCED',
            resolvedAppointmentId: booking.appointment.id,
          },
        }).catch(() => undefined)

        results.push({
          localTempRef: item.localTempRef,
          status: 'SYNCED',
          appointmentId: booking.appointment.id,
          tokenNumber: booking.appointment.tokenNumber,
        })
      } else if (item.actionType === 'CHECK_IN' && item.appointmentId) {
        const existingAppt = await prisma.appointment.findUnique({ where: { id: item.appointmentId } })
        if (!existingAppt || existingAppt.status === AppointmentStatus.CANCELLED || existingAppt.status === AppointmentStatus.COMPLETED || ((existingAppt as { clinicId?: string }).clinicId && (existingAppt as { clinicId?: string }).clinicId !== clinicId)) {
          const detail = !existingAppt
            ? 'Appointment not found'
            : ((existingAppt as { clinicId?: string }).clinicId && (existingAppt as { clinicId?: string }).clinicId !== clinicId)
              ? 'Cross-clinic appointment rejected'
              : `Newer server state is ${existingAppt.status}`
          await prisma.offlineOutageBatch?.create?.({
            data: {
              clinicId,
              staffUserId: authUser.id,
              localTempRef: item.localTempRef,
              actionType: item.actionType,
              payload: item as unknown as Record<string, never>,
              status: 'CONFLICT',
              conflictDetail: detail,
              resolvedAppointmentId: existingAppt?.id ?? null,
            },
          }).catch(() => undefined)
          results.push({ localTempRef: item.localTempRef, status: 'CONFLICT', appointmentId: item.appointmentId, detail })
          continue
        }

        if (existingAppt.status === AppointmentStatus.CONFIRMED) {
          await prisma.appointment.update({
            where: { id: existingAppt.id },
            data: { status: AppointmentStatus.IN_QUEUE, checkedInAt: new Date() },
          })
        }
        await prisma.offlineOutageBatch?.create?.({
          data: {
            clinicId,
            staffUserId: authUser.id,
            localTempRef: item.localTempRef,
            actionType: item.actionType,
            payload: item as unknown as Record<string, never>,
            status: 'SYNCED',
            resolvedAppointmentId: existingAppt.id,
          },
        }).catch(() => undefined)
        results.push({
          localTempRef: item.localTempRef,
          status: 'SYNCED',
          appointmentId: existingAppt.id,
          tokenNumber: existingAppt.tokenNumber,
        })
      } else if (item.actionType === 'CASH_PAYMENT' && item.appointmentId) {
        const existingAppt = await prisma.appointment.findUnique({ where: { id: item.appointmentId } })
        const cashApptClinic = (existingAppt as { clinicId?: string } | null)?.clinicId
        if (cashApptClinic && cashApptClinic !== clinicId) {
          results.push({ localTempRef: item.localTempRef, status: 'CONFLICT', appointmentId: item.appointmentId, detail: 'Cross-clinic appointment rejected.' })
          continue
        }
        if (existingAppt?.paymentStatus === PaymentStatus.CAPTURED || existingAppt?.paymentStatus === PaymentStatus.CASH_COLLECTED) {
          results.push({
            localTempRef: item.localTempRef,
            status: 'CONFLICT',
            appointmentId: existingAppt.id,
            detail: `Server already recorded payment (${existingAppt.paymentStatus}).`,
          })
          continue
        }
        const paid = await verifyAppointmentPaymentByStaff(prisma, {
          appointmentId: item.appointmentId,
          method: item.paymentMethod ?? 'CASH',
          recordedByUserId: authUser.id,
          reason: `Outage cash recovery (${item.localTempRef})`,
        })
        if ('error' in paid) {
          results.push({ localTempRef: item.localTempRef, status: 'CONFLICT', detail: paid.error })
        } else {
          results.push({
            localTempRef: item.localTempRef,
            status: 'SYNCED',
            appointmentId: item.appointmentId,
            tokenNumber: paid.appointment?.tokenNumber ?? null,
          })
        }
      }
    }

    await recordAuditLog(prisma, {
      clinicId,
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'OFFLINE_OUTAGE_REPLAY',
      resourceType: 'OfflineOutageBatch',
      summary: `Replayed ${results.length} outage action(s).`,
    })

    response.json({ replayed: results.length, results })
  })

  return router
}
