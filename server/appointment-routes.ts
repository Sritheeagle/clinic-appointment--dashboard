import {
  AppointmentStatus,
  BookingSource,
  DoctorSessionStatus,
  Prisma,
  UserRole,
  type PrismaClient,
} from './generated/prisma/client.js'
import { Router } from 'express'
import { z } from 'zod'
import { recordAppointmentStateEvent, recordAuditLog, resolveClinicPolicy } from './audit.js'
import {
  authenticate,
  authorize,
  getOptionalAuthUser,
  requireAuthUser,
} from './auth.js'
import { createConfirmedAppointment } from './booking.js'
import { applyDisruptionReschedule, requestOrProcessRefund } from './cancellations.js'
import { DEFAULT_CLINIC_ID, getRedactedConfigInventory } from './config.js'
import { getClinicUpiPayeeName, getClinicUpiVpa, getRazorpayConfig, initiateAppointmentPayment, isPaymentRequiredBeforeConfirm } from './payments.js'
import {
  appointmentDateValue,
  generateAvailableSlots,
  isSlotConflict,
  listSpecialtySlotAvailability,
} from './slots.js'
import { formatClinicTime, getClinicDateKey, getClinicWeekday, localTimeToUtc } from './time.js'
import {
  computeDoctorQueueProjection,
  enqueueBookingConfirmation,
  getDoctorSessionSnapshot,
  recalculateQueue,
  requeueAppointment,
  skipQueueAppointment,
  updateQueueAfterStatusChange,
} from './queue.js'
import { allocateNextTokenNumber } from './token-allocator.js'
import {
  format12HourWhatsAppTime,
  getMetaConfiguration,
  sendWhatsAppTextMessage,
} from './notifications/meta-whatsapp.js'

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
})
const bookingSchema = z.object({
  specialtyId: z.string().uuid(),
  doctorId: z.string().uuid(),
  appointmentDate: dateSchema,
  startTime: z.string().datetime({ offset: true }),
  patientGender: z.string().trim().min(1).max(30).nullable().optional(),
  dependantId: z.string().uuid().nullable().optional(),
  isEmergency: z.boolean().optional(),
})
const dependantSchema = z.object({
  fullName: z.string().trim().min(2).max(160),
  age: z.number().int().min(0).max(120).nullable().optional(),
  gender: z.string().trim().min(1).max(30).nullable().optional(),
  relationship: z.string().trim().min(2).max(50),
  isAdultVerified: z.boolean().optional(),
  canViewHistory: z.boolean().optional(),
})
const statusSchema = z.object({ status: z.nativeEnum(AppointmentStatus) })
const medicalRecordSchema = z.object({
  appointmentId: z.string().uuid(),
  symptoms: z.string().trim().min(1).max(4000),
  diagnosis: z.string().trim().min(1).max(4000),
  prescriptions: z.string().trim().max(4000).optional().default(''),
  notes: z.string().trim().max(4000).optional().default(''),
  followUpDate: dateSchema.nullable().optional(),
})
const transitionMap: Record<AppointmentStatus, AppointmentStatus[]> = {
  [AppointmentStatus.PENDING]: [AppointmentStatus.CONFIRMED, AppointmentStatus.CANCELLED],
  [AppointmentStatus.CONFIRMED]: [
    AppointmentStatus.IN_QUEUE,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
    AppointmentStatus.SKIPPED,
  ],
  [AppointmentStatus.IN_QUEUE]: [AppointmentStatus.IN_CONSULTATION, AppointmentStatus.NO_SHOW, AppointmentStatus.SKIPPED],
  [AppointmentStatus.SKIPPED]: [AppointmentStatus.IN_QUEUE, AppointmentStatus.NO_SHOW, AppointmentStatus.CANCELLED],
  [AppointmentStatus.IN_CONSULTATION]: [AppointmentStatus.COMPLETED],
  [AppointmentStatus.COMPLETED]: [],
  [AppointmentStatus.CANCELLED]: [],
  [AppointmentStatus.NO_SHOW]: [AppointmentStatus.IN_QUEUE],
}
const activeConsultationQueueStatuses = [
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_QUEUE,
  AppointmentStatus.IN_CONSULTATION,
  AppointmentStatus.SKIPPED,
]
const activeAppointmentStatuses = [
  AppointmentStatus.PENDING,
  ...activeConsultationQueueStatuses,
]
const timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC'
const maximumBookingDays = 90
const returningPatientWindowMs = 7 * 24 * 60 * 60 * 1000

function csvCell(value: string) {
  const safeValue = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value
  return `"${safeValue.replaceAll('"', '""')}"`
}

function isWithinBookingWindow(date: string) {
  const today = getClinicDateKey(new Date(), timeZone)
  const difference = (
    Date.parse(`${date}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)
  ) / 86_400_000

  return difference >= 0 && difference <= maximumBookingDays
}

function isAllowedTransition(role: UserRole, from: AppointmentStatus, to: AppointmentStatus) {
  if (role === UserRole.ADMIN) {
    return from !== to
  }

  if (!transitionMap[from].includes(to)) {
    return false
  }

  if (to === AppointmentStatus.CANCELLED) {
    return role === UserRole.PATIENT || role === UserRole.STAFF
  }

  if (to === AppointmentStatus.IN_QUEUE || to === AppointmentStatus.NO_SHOW || to === AppointmentStatus.SKIPPED) {
    return role === UserRole.DOCTOR || role === UserRole.STAFF
  }

  if (to === AppointmentStatus.IN_CONSULTATION || to === AppointmentStatus.COMPLETED) {
    return role === UserRole.DOCTOR
  }

  return role === UserRole.STAFF
}

async function resolveWhatsAppRecipients(
  prisma: PrismaClient,
  {
    doctorId,
    patientPhone,
    patientWhatsappConsent,
    patientMobile,
  }: {
    doctorId: string
    patientPhone: string | null
    patientWhatsappConsent: boolean
    patientMobile: string | null
  },
) {
  const candidates = new Set<string>()
  if (patientWhatsappConsent && patientPhone) {
    candidates.add(patientPhone)
  }
  if (patientMobile) {
    candidates.add(patientMobile)
  }

  const lookupMobile = patientMobile ?? patientPhone
  if (lookupMobile && typeof prisma.whatsAppBookingSession?.findFirst === 'function') {
    const matchingSession = await prisma.whatsAppBookingSession.findFirst({
      where: {
        doctorId,
        patientMobile: lookupMobile,
      },
      select: { phone: true },
    }).catch(() => null)
    if (matchingSession?.phone) {
      candidates.add(matchingSession.phone)
    }
  }

  return Array.from(candidates)
}

async function dispatchDirectWhatsAppText(
  recipients: string[],
  message: string,
  logPrefix: string,
) {
  if (recipients.length === 0) return { sentCount: 0, lastError: null as string | null }
  const configuration = getMetaConfiguration()
  if (!configuration) return { sentCount: 0, lastError: 'Meta WhatsApp is not configured.' }

  let sentCount = 0
  let lastError: string | null = null
  const deliveries = await Promise.allSettled(
    recipients.map((recipient) => sendWhatsAppTextMessage(configuration, recipient, message)),
  )

  for (const delivery of deliveries) {
    if (delivery.status === 'fulfilled') {
      sentCount += 1
    } else {
      lastError = delivery.reason instanceof Error ? delivery.reason.message : 'unknown error'
      console.error(`${logPrefix}:`, lastError)
    }
  }

  return { sentCount, lastError }
}

async function resolvePublicClinicId(
  prisma: PrismaClient,
  request: { cookies?: Record<string, unknown>; query?: Record<string, unknown> },
): Promise<string> {
  const authUser = getOptionalAuthUser(request as never)
  if (authUser?.clinicId) {
    return authUser.clinicId
  }
  const slug = typeof request.query?.clinicSlug === 'string' ? request.query.clinicSlug.trim() : ''
  if (slug && typeof (prisma as { clinic?: { findUnique?: unknown } }).clinic?.findUnique === 'function') {
    const clinic = await prisma.clinic.findUnique({ where: { slug }, select: { id: true } }).catch(() => null)
    if (clinic?.id) return clinic.id
  }
  return DEFAULT_CLINIC_ID
}

export function createAppointmentRouter(prisma: PrismaClient) {
  const router = Router()

  router.get('/clinic/config', async (request, response) => {
    const clinicId = await resolvePublicClinicId(prisma, request)
    const policy = await resolveClinicPolicy(prisma, clinicId)
    const inv = getRedactedConfigInventory()
    response.json({
      clinic: policy,
      emergencyCare: {
        helpline: '108 / 112',
        deskGuidance: 'For medical emergencies, call 108 / 112 immediately or go straight to the Carepoint Emergency / Triage Desk. Emergency care never requires online payment or an OP queue token.',
        paidPriorityEnabled: false,
      },
      releaseVersion: inv.releaseVersion,
      whatsappMode: inv.whatsappMode,
      razorpayMode: inv.razorpayMode,
    })
  })

  router.get('/specialties', async (request, response) => {
    const clinicId = await resolvePublicClinicId(prisma, request)
    const scopeByClinic = clinicId !== DEFAULT_CLINIC_ID || typeof (prisma as { clinic?: { findUnique?: unknown } }).clinic?.findUnique === 'function'
    const specialties = await prisma.specialty.findMany({
      where: { ...(scopeByClinic ? { clinicId } : {}), isActive: true },
      select: { id: true, name: true, description: true },
      orderBy: { name: 'asc' },
    })
    response.json({ specialties })
  })

  router.get('/slots', async (request, response) => {
    const specialtyId = z.string().uuid().safeParse(request.query.specialtyId)
    const date = dateSchema.safeParse(request.query.date)

    if (!specialtyId.success || !date.success) {
      response.status(400).json({ error: 'specialtyId and a valid date (YYYY-MM-DD) are required.' })
      return
    }

    if (!isWithinBookingWindow(date.data)) {
      response.status(400).json({ error: 'Appointments can only be searched from today through the next 90 days.' })
      return
    }

    const clinicId = await resolvePublicClinicId(prisma, request)
    const scopeByClinic = clinicId !== DEFAULT_CLINIC_ID || typeof (prisma as { clinic?: { findUnique?: unknown } }).clinic?.findUnique === 'function'
    const availability = await listSpecialtySlotAvailability(
      specialtyId.data,
      date.data,
      new Date(),
      timeZone,
      prisma,
      14,
      scopeByClinic ? clinicId : undefined,
    )
    response.json({ ...availability, timeZone })
  })

  router.get('/dependants', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const dependants = typeof prisma.dependant?.findMany === 'function'
      ? await prisma.dependant.findMany({
        where: { userId: user.id },
        select: { id: true, fullName: true, age: true, gender: true, relationship: true, canViewHistory: true, isAdultVerified: true, revokedAt: true },
        orderBy: { createdAt: 'asc' },
      })
      : []
    response.json({ dependants: dependants.filter((d) => !d.revokedAt) })
  })

  router.post('/dependants', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const parsed = dependantSchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid family member details.', details: parsed.error.flatten() })
      return
    }

    const isMinor = typeof parsed.data.age === 'number' && parsed.data.age < 18
    const canViewHistory = parsed.data.canViewHistory ?? isMinor
    const dependant = await prisma.dependant.create({
      data: {
        userId: user.id,
        fullName: parsed.data.fullName,
        age: parsed.data.age ?? null,
        gender: parsed.data.gender ?? null,
        relationship: parsed.data.relationship,
        ...(isMinor ? {} : { isAdultVerified: Boolean(parsed.data.isAdultVerified) }),
        canViewHistory,
      },
      select: { id: true, fullName: true, age: true, gender: true, relationship: true, canViewHistory: true, isAdultVerified: true },
    })

    response.status(201).json({ dependant })
  })

  router.patch('/dependants/:id/authorization', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const depId = z.string().uuid().safeParse(request.params.id)
    const body = z.object({
      canViewHistory: z.boolean().optional(),
      isAdultVerified: z.boolean().optional(),
      revoke: z.boolean().optional(),
    }).safeParse(request.body ?? {})

    if (!depId.success || !body.success) {
      response.status(400).json({ error: 'Invalid family authorization payload.' })
      return
    }

    const existing = await prisma.dependant.findFirst({ where: { id: depId.data, userId: user.id } })
    if (!existing) {
      response.status(404).json({ error: 'Family member profile not found.' })
      return
    }

    const updated = await prisma.dependant.update({
      where: { id: existing.id },
      data: {
        ...(body.data.canViewHistory !== undefined ? { canViewHistory: body.data.canViewHistory } : {}),
        ...(body.data.isAdultVerified !== undefined ? { isAdultVerified: body.data.isAdultVerified } : {}),
        ...(body.data.revoke ? { revokedAt: new Date(), canViewHistory: false } : {}),
      },
    })
    await recordAuditLog(prisma, {
      clinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
      actorUserId: user.id,
      actorRole: user.role,
      action: body.data.revoke ? 'CAREGIVER_REVOKED' : 'CAREGIVER_PERMISSION_UPDATED',
      resourceType: 'Dependant',
      resourceId: existing.id,
      summary: `Caregiver access updated (canViewHistory=${updated.canViewHistory}, revoked=${Boolean(updated.revokedAt)})`,
    })
    response.json({ dependant: updated })
  })

  router.post('/appointments', authenticate, async (request, response) => {
    const parsed = bookingSchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid appointment details.', details: parsed.error.flatten() })
      return
    }

    const user = requireAuthUser(request)

    if (user.role !== UserRole.PATIENT) {
      response.status(403).json({ error: 'Only patient accounts can book appointments.' })
      return
    }

    const { doctorId, specialtyId, appointmentDate, startTime, patientGender, dependantId, isEmergency } = parsed.data
    if (isEmergency) {
      response.status(400).json({
        error: 'Paid/priority emergency booking is disabled. Call 108 / 112 immediately or visit the Carepoint Emergency / Triage Desk — emergency care never requires online payment or a queue token.',
        emergencyCare: { helpline: '108 / 112', paymentRequired: false, automatedTriage: false },
      })
      return
    }
    const requestedStart = new Date(startTime)

    if (!isWithinBookingWindow(appointmentDate)) {
      response.status(400).json({ error: 'Appointments can only be booked from today through the next 90 days.' })
      return
    }

    if (getClinicDateKey(requestedStart, timeZone) !== appointmentDate) {
      response.status(400).json({ error: 'startTime must fall on appointmentDate in the clinic time zone.' })
      return
    }

    let dependantDetails: { id: string; age: number | null; gender: string | null; revokedAt?: Date | null } | null = null
    if (dependantId) {
      dependantDetails = await prisma.dependant.findFirst({
        where: { id: dependantId, userId: user.id },
        select: { id: true, age: true, gender: true, revokedAt: true },
      })
      if (!dependantDetails || dependantDetails.revokedAt) {
        response.status(404).json({ error: 'Selected family member was not found or authorization was revoked.' })
        return
      }
    }

    try {
      const requirePaymentBeforeConfirm = isPaymentRequiredBeforeConfirm()
      const idemHeader = typeof request.get('idempotency-key') === 'string' ? request.get('idempotency-key')!.trim() : null
      const result = await createConfirmedAppointment(prisma, {
        clinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
        patientId: user.id,
        doctorId,
        specialtyId,
        appointmentDate,
        requestedStart,
        timeZone,
        source: BookingSource.WEB,
        idempotencyKey: idemHeader,
        status: requirePaymentBeforeConfirm ? AppointmentStatus.PENDING : AppointmentStatus.CONFIRMED,
        actorUserId: user.id,
        actorRole: user.role,
        ...(dependantDetails
          ? {
            dependantId: dependantDetails.id,
            patientAge: dependantDetails.age,
            patientGender: patientGender ?? dependantDetails.gender,
          }
          : (patientGender !== undefined ? { patientGender } : {})),
      })

      if ('error' in result) {
        response.status(409).json({ error: result.error })
        return
      }

      const payInit = await initiateAppointmentPayment(prisma, {
        appointmentId: result.appointment.id,
        userId: user.id,
        amountPaise: result.appointment.consultationFeePaise,
        sendWhatsAppLink: true,
      }).catch(() => null)
      const initiatedPayment = payInit && 'payment' in payInit ? payInit.payment : null
      if (initiatedPayment && typeof result.appointment === 'object' && result.appointment) {
        result.appointment.paymentStatus = initiatedPayment.status
      }

      const rzpConfig = getRazorpayConfig()
      response.status(201).json({
        appointment: result.appointment,
        payment: initiatedPayment,
        upiVpa: getClinicUpiVpa(),
        upiPayeeName: getClinicUpiPayeeName(),
        razorpayConfigured: rzpConfig.configured,
        razorpayKeyId: rzpConfig.configured ? rzpConfig.keyId : null,
        notificationQueued: result.notificationQueued,
        timeZone,
      })
    } catch (error) {
      if (isSlotConflict(error)) {
        response.status(409).json({ error: 'That appointment slot was booked by another request.' })
        return
      }

      throw error
    }
  })

  router.post('/appointments/:id/reschedule', authenticate, async (request, response) => {
    const appointmentId = z.string().uuid().safeParse(request.params.id)
    const parsed = bookingSchema.safeParse(request.body)

    if (!appointmentId.success || !parsed.success) {
      response.status(400).json({ error: 'A valid appointment id and new booking slot are required.' })
      return
    }

    const user = requireAuthUser(request)
    if (user.role !== UserRole.PATIENT) {
      response.status(403).json({ error: 'Only patient accounts can reschedule appointments.' })
      return
    }

    const { doctorId, specialtyId, appointmentDate, startTime } = parsed.data
    const requestedStart = new Date(startTime)

    if (!isWithinBookingWindow(appointmentDate)) {
      response.status(400).json({ error: 'Appointments can only be scheduled from today through the next 90 days.' })
      return
    }

    if (getClinicDateKey(requestedStart, timeZone) !== appointmentDate) {
      response.status(400).json({ error: 'startTime must fall on appointmentDate in the clinic time zone.' })
      return
    }

    try {
      const existingCheck = await prisma.appointment.findUnique({
        where: { id: appointmentId.data },
        select: { id: true, disruptionStatus: true },
      })
      if (existingCheck?.disruptionStatus === 'DOCTOR_CANCELLED') {
        const disruptedMove = await applyDisruptionReschedule(prisma, {
          appointmentId: appointmentId.data,
          targetDoctorId: doctorId,
          newDate: appointmentDate,
          newStartTimeIso: startTime,
          actorUserId: user.id,
          actorRole: user.role,
          timeZone,
        })
        if ('error' in disruptedMove) {
          response.status(disruptedMove.statusCode ?? 409).json({ error: disruptedMove.error })
          return
        }
        response.json({
          appointment: disruptedMove.appointment,
          paymentReused: disruptedMove.paymentReused,
          notificationQueued: true,
          timeZone,
        })
        return
      }

      const result = await prisma.$transaction(async (transaction) => {
        const existing = await transaction.appointment.findUnique({
          where: { id: appointmentId.data },
          select: {
            id: true,
            clinicId: true,
            patientId: true,
            doctorId: true,
            appointmentDate: true,
            status: true,
            paymentStatus: true,
            tokenNumber: true,
          },
        })

        if (!existing) {
          return { error: 'Appointment not found.' as const, statusCode: 404 }
        }

        if (existing.patientId !== user.id) {
          return { error: 'You cannot reschedule another patient appointment.' as const, statusCode: 403 }
        }
        const callerClinicId = user.clinicId ?? DEFAULT_CLINIC_ID
        if (existing.clinicId && existing.clinicId !== callerClinicId) {
          return { error: 'Appointment does not belong to your clinic.' as const, statusCode: 403 }
        }

        if (existing.status !== AppointmentStatus.CONFIRMED && existing.status !== AppointmentStatus.PENDING) {
          return { error: 'Only pending or confirmed appointments can be rescheduled.' as const, statusCode: 409 }
        }

        await transaction.$queryRaw(Prisma.sql`
          SELECT id FROM clinic_doctor_profiles
          WHERE id = ${doctorId}::uuid
          FOR UPDATE
        `)

        const weekday = getClinicWeekday(appointmentDate)
        const doctor = await transaction.doctorProfile.findUnique({
          where: { id: doctorId },
          include: {
            user: { select: { isActive: true, firstName: true, lastName: true } },
            specialty: { select: { id: true, name: true, isActive: true } },
            schedules: { where: { dayOfWeek: weekday } },
          },
        })

        if (
          !doctor
          || !doctor.isAvailable
          || !doctor.user.isActive
          || !doctor.specialty.isActive
          || doctor.specialtyId !== specialtyId
        ) {
          return { error: 'The selected doctor is not available for this specialty.' as const, statusCode: 409 }
        }

        const schedule = doctor.schedules[0]
        if (!schedule) {
          return { error: 'The doctor does not have a schedule for that day.' as const, statusCode: 409 }
        }

        const dateValue = appointmentDateValue(appointmentDate)
        const bookedAppointments = await transaction.appointment.findMany({
          where: {
            doctorId,
            appointmentDate: dateValue,
            status: { not: AppointmentStatus.CANCELLED },
            id: { not: existing.id },
          },
          select: { startTime: true, endTime: true },
        })
        const availableSlots = generateAvailableSlots(
          appointmentDate,
          schedule,
          bookedAppointments,
          timeZone,
          new Date(),
        )
        const selectedSlot = availableSlots.find((slot) => slot.startTime === requestedStart.toISOString())

        if (!selectedSlot) {
          return { error: 'That appointment slot is no longer available.' as const, statusCode: 409 }
        }

        const isPaidOrConfirmed = existing.status === AppointmentStatus.CONFIRMED
          || existing.paymentStatus === 'CAPTURED'
          || existing.paymentStatus === 'CASH_COLLECTED'
          || existing.paymentStatus === 'WAIVED'
        const nextStatus = isPaidOrConfirmed ? AppointmentStatus.CONFIRMED : AppointmentStatus.PENDING

        const sameDoctorAndDate = existing.doctorId === doctorId
          && existing.appointmentDate.toISOString().slice(0, 10) === appointmentDate
        let tokenNumber = existing.tokenNumber
        if (nextStatus === AppointmentStatus.CONFIRMED && (!sameDoctorAndDate || tokenNumber === null)) {
          tokenNumber = await allocateNextTokenNumber(transaction, {
            clinicId: existing.clinicId ?? DEFAULT_CLINIC_ID,
            doctorId,
            appointmentDate: dateValue,
          })
        } else if (nextStatus === AppointmentStatus.PENDING) {
          tokenNumber = null
        }

        const updated = await transaction.appointment.update({
          where: { id: existing.id },
          data: {
            doctorId,
            specialtyId,
            appointmentDate: dateValue,
            startTime: requestedStart,
            endTime: new Date(selectedSlot.endTime),
            status: nextStatus,
            tokenNumber,
            estimatedStartTime: null,
          },
          select: {
            id: true,
            patientId: true,
            doctorId: true,
            specialtyId: true,
            appointmentDate: true,
            startTime: true,
            endTime: true,
            status: true,
            tokenNumber: true,
            patientGender: true,
            patientAge: true,
            patientMobile: true,
            healthIssue: true,
            estimatedStartTime: true,
            patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
            doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
            specialty: { select: { id: true, name: true } },
          },
        })

        const notificationQueued = nextStatus === AppointmentStatus.CONFIRMED
          ? await enqueueBookingConfirmation(transaction, updated)
          : false
        return { appointment: updated, notificationQueued }
      })

      if ('error' in result) {
        response.status(result.statusCode ?? 409).json({ error: result.error })
        return
      }

      response.json({
        appointment: result.appointment,
        notificationQueued: result.notificationQueued,
        timeZone,
      })
    } catch (error) {
      if (isSlotConflict(error)) {
        response.status(409).json({ error: 'That appointment slot was booked by another request.' })
        return
      }

      throw error
    }
  })

  router.post('/appointments/:id/disruption-choice', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.id)
    const body = z.object({
      choice: z.enum(['RESCHEDULE', 'REFUND']),
      targetDoctorId: z.string().uuid().optional(),
      appointmentDate: dateSchema.optional(),
      startTime: z.string().datetime({ offset: true }).optional(),
      reason: z.string().trim().max(300).optional(),
    }).safeParse(request.body ?? {})

    if (!parsedId.success || !body.success) {
      response.status(400).json({ error: 'Valid appointment id and choice (RESCHEDULE or REFUND) are required.' })
      return
    }

    if (body.data.choice === 'RESCHEDULE') {
      if (!body.data.appointmentDate || !body.data.startTime) {
        response.status(400).json({ error: 'appointmentDate and startTime are required to reschedule.' })
        return
      }
      const res = await applyDisruptionReschedule(prisma, {
        appointmentId: parsedId.data,
        targetDoctorId: body.data.targetDoctorId,
        newDate: body.data.appointmentDate,
        newStartTimeIso: body.data.startTime,
        actorUserId: user.id,
        actorRole: user.role,
        callerClinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
        timeZone,
      })
      if ('error' in res) {
        response.status(res.statusCode ?? 409).json({ error: res.error })
        return
      }
      response.json(res)
      return
    }

    const refundRes = await requestOrProcessRefund(prisma, {
      appointmentId: parsedId.data,
      reason: body.data.reason || 'Patient requested refund after doctor cancellation',
      actorUserId: user.id,
      actorRole: user.role,
      processImmediately: user.role === UserRole.ADMIN,
    })
    if ('error' in refundRes) {
      response.status(refundRes.statusCode ?? 400).json({ error: refundRes.error })
      return
    }
    response.json(refundRes)
  })

  router.get('/appointments', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const dateQuery = request.query.date
    const parsedDate = dateQuery === undefined ? undefined : dateSchema.safeParse(dateQuery)

    if (parsedDate && !parsedDate.success) {
      response.status(400).json({ error: 'date must use the YYYY-MM-DD format.' })
      return
    }

    const where: Prisma.AppointmentWhereInput = {
      clinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
    }

    if (parsedDate?.success) {
      where.appointmentDate = appointmentDateValue(parsedDate.data)
    }

    if (user.role === UserRole.PATIENT) {
      where.patientId = user.id
    } else if (user.role === UserRole.DOCTOR) {
      const doctor = await prisma.doctorProfile.findUnique({ where: { userId: user.id }, select: { id: true } })

      if (!doctor) {
        response.status(403).json({ error: 'Doctor profile is not configured.' })
        return
      }

      where.doctorId = doctor.id
    }

    const appointments = await prisma.appointment.findMany({
      where,
      select: user.role === UserRole.PATIENT
        ? {
          id: true,
          appointmentDate: true,
          startTime: true,
          status: true,
          isEmergency: true,
          tokenNumber: true,
          dependantId: true,
          patientGender: true,
          patientAge: true,
          healthIssue: true,
          vitals: true,
          estimatedStartTime: true,
          consultationFeePaise: true,
          paymentStatus: true,
          patient: { select: { id: true } },
          dependant: { select: { id: true, fullName: true, relationship: true, age: true, gender: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
          medicalHistory: {
            select: {
              id: true,
              symptoms: true,
              diagnosis: true,
              prescriptions: true,
              notes: true,
              followUpDate: true,
              createdAt: true,
            },
          },
        }
        : {
          id: true,
          patientId: true,
          doctorId: true,
          specialtyId: true,
          appointmentDate: true,
          startTime: true,
          endTime: true,
          status: true,
          source: true,
          isEmergency: true,
          tokenNumber: true,
          queuePosition: true,
          dependantId: true,
          patientGender: true,
          patientAge: true,
          patientMobile: true,
          healthIssue: true,
          vitals: true,
          estimatedStartTime: true,
          etaRangeMin: true,
          etaRangeMax: true,
          etaUpdatedAt: true,
          disruptionStatus: true,
          disruptionReason: true,
          consultationFeePaise: true,
          paymentStatus: true,
          patient: { select: { id: true, firstName: true, lastName: true } },
          dependant: { select: { id: true, fullName: true, relationship: true, age: true, gender: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
          medicalHistory: {
            select: {
              id: true,
              symptoms: true,
              diagnosis: true,
              prescriptions: true,
              notes: true,
              followUpDate: true,
              createdAt: true,
            },
          },
        },
      orderBy: [{ appointmentDate: 'asc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
    })

    const rzpConfig = getRazorpayConfig()
    if (user.role !== UserRole.PATIENT || appointments.length === 0) {
      response.json({
        appointments,
        upiVpa: getClinicUpiVpa(),
        upiPayeeName: getClinicUpiPayeeName(),
        razorpayConfigured: rzpConfig.configured,
        razorpayKeyId: rzpConfig.configured ? rzpConfig.keyId : null,
        timeZone,
      })
      return
    }

    const activeQueueStatuses: AppointmentStatus[] = [
      AppointmentStatus.CONFIRMED,
      AppointmentStatus.IN_QUEUE,
      AppointmentStatus.IN_CONSULTATION,
    ]
    const activeEntries = appointments.filter((entry) => activeQueueStatuses.includes(entry.status))

    const policyByDependantId = new Map<string, { isAdultVerified?: boolean; canViewHistory?: boolean }>()
    const depIds = appointments.map((e) => e.dependantId).filter((id): id is string => Boolean(id))
    if (depIds.length > 0 && typeof prisma.dependant?.findMany === 'function') {
      const deps = await prisma.dependant.findMany({
        where: { id: { in: depIds } },
        select: { id: true, isAdultVerified: true, canViewHistory: true },
      }).catch(() => [])
      for (const dep of deps) {
        policyByDependantId.set(dep.id, dep)
      }
    }

    const extraMetaByApptId = new Map<string, {
      source?: string
      disruptionStatus?: string | null
      disruptionReason?: string | null
      etaRangeMin?: number | null
      etaRangeMax?: number | null
      etaUpdatedAt?: Date | null
      queuePosition?: number | null
    }>()
    if (appointments.length > 0 && typeof prisma.appointment.findMany === 'function') {
      // Optionally enrich v2 metadata on full stateful/Postgres Prisma clients without altering dashboard select test
      const firstHasExtras = Object.hasOwn(appointments[0], 'disruptionStatus')
      if (firstHasExtras) {
        for (const a of appointments) {
          const rec = a as Record<string, unknown>
          extraMetaByApptId.set(a.id, {
            source: rec.source as string | undefined,
            disruptionStatus: rec.disruptionStatus as string | null,
            disruptionReason: rec.disruptionReason as string | null,
          })
        }
      }
    }

    // Enforce caregiver clinical history isolation: if booking is for an adult dependant without history access, withhold medicalHistory!
    const sanitizedForCaregiver = (entry: (typeof appointments)[number]) => {
      const dep = (entry as { dependant?: { isAdultVerified?: boolean; canViewHistory?: boolean; age?: number | null } | null }).dependant
      const depPolicy = entry.dependantId ? policyByDependantId.get(entry.dependantId) : undefined
      const isAdultDep = Boolean(dep && (dep.isAdultVerified || depPolicy?.isAdultVerified || (typeof dep.age === 'number' && dep.age >= 18)))
      const canView = depPolicy?.canViewHistory ?? dep?.canViewHistory ?? true
      const restrictedHistory = isAdultDep && canView === false
      const extras = extraMetaByApptId.get(entry.id)
      const enriched = extras ? { ...entry, ...extras } : entry
      if (!restrictedHistory) return enriched
      return {
        ...enriched,
        medicalHistory: null,
        historyRestrictedByCaregiverPolicy: true,
      }
    }

    if (activeEntries.length === 0) {
      response.json({
        appointments: appointments.map((entry) => ({ ...sanitizedForCaregiver(entry), servingTokenNumber: null })),
        upiVpa: getClinicUpiVpa(),
        upiPayeeName: getClinicUpiPayeeName(),
        razorpayConfigured: rzpConfig.configured,
        razorpayKeyId: rzpConfig.configured ? rzpConfig.keyId : null,
        timeZone,
      })
      return
    }

    const uniqueDoctorDates = Array.from(
      new Map(
        activeEntries.map((entry) => [
          `${entry.doctor.id}:${entry.appointmentDate.toISOString().slice(0, 10)}`,
          { doctorId: entry.doctor.id, appointmentDate: entry.appointmentDate },
        ]),
      ).values(),
    )

    const servingRows = await prisma.appointment.findMany({
      where: {
        OR: uniqueDoctorDates,
        status: { in: [AppointmentStatus.IN_CONSULTATION, AppointmentStatus.IN_QUEUE] },
      },
      select: {
        doctorId: true,
        appointmentDate: true,
        status: true,
        tokenNumber: true,
      },
      orderBy: [{ tokenNumber: 'asc' }],
    })

    const servingByDoctorDate = new Map<string, number>()

    for (const row of servingRows) {
      if (row.tokenNumber === null || row.tokenNumber === undefined) continue
      const key = `${row.doctorId}:${row.appointmentDate.toISOString().slice(0, 10)}`
      if (row.status === AppointmentStatus.IN_CONSULTATION) {
        servingByDoctorDate.set(key, row.tokenNumber)
      } else if (!servingByDoctorDate.has(key)) {
        servingByDoctorDate.set(key, row.tokenNumber)
      }
    }

    // Compute ONE authoritative server-derived wait/ETA projection shared across Patient, Doctor, Reception & Admin
    const projectionByDoctorDate = new Map<string, Awaited<ReturnType<typeof computeDoctorQueueProjection>>>()
    if (typeof prisma.doctorProfile?.findUnique === 'function') {
      const now = new Date()
      for (const pair of uniqueDoctorDates) {
        const key = `${pair.doctorId}:${pair.appointmentDate.toISOString().slice(0, 10)}`
        const proj = await computeDoctorQueueProjection(prisma, pair.doctorId, pair.appointmentDate, now, timeZone).catch(() => null)
        if (proj) projectionByDoctorDate.set(key, proj)
      }
    }

    response.json({
      appointments: appointments.map((rawEntry) => {
        const entry = sanitizedForCaregiver(rawEntry)
        const key = `${entry.doctor.id}:${entry.appointmentDate.toISOString().slice(0, 10)}`
        const proj = projectionByDoctorDate.get(key)
        const entryProj = proj?.entriesById.get(entry.id)
        const isActive = activeQueueStatuses.includes(entry.status)
        return {
          ...entry,
          servingTokenNumber: isActive ? (servingByDoctorDate.get(key) ?? null) : null,
          ...(isActive && entryProj
            ? {
              queuePosition: entryProj.queuePosition,
              waitMinutes: entryProj.waitMinutes,
              estimatedStartTime: entryProj.estimatedStartTime ?? entry.estimatedStartTime,
              etaRangeMin: entryProj.etaRangeMin,
              etaRangeMax: entryProj.etaRangeMax,
              etaUpdatedAt: entryProj.etaUpdatedAt.toISOString(),
            }
            : {}),
          ...(isActive && proj?.doctorSession ? { doctorSession: proj.doctorSession } : {}),
        }
      }),
      upiVpa: getClinicUpiVpa(),
      upiPayeeName: getClinicUpiPayeeName(),
      razorpayConfigured: rzpConfig.configured,
      razorpayKeyId: rzpConfig.configured ? rzpConfig.keyId : null,
      timeZone,
    })
  })

  router.patch('/appointments/:id/status', authenticate, async (request, response) => {
    const appointmentId = z.string().uuid().safeParse(request.params.id)
    const parsed = statusSchema.safeParse(request.body)

    if (!appointmentId.success || !parsed.success) {
      response.status(400).json({ error: 'A valid appointment id and status are required.' })
      return
    }

    const user = requireAuthUser(request)
    const nextStatus = parsed.data.status

    const result = await prisma.$transaction(async (transaction) => {
      const currentAppointment = await transaction.appointment.findUnique({
        where: { id: appointmentId.data },
      })

      if (!currentAppointment) {
        return { error: 'Appointment not found.' as const, statusCode: 404 }
      }

      await transaction.$queryRaw(Prisma.sql`
        SELECT id FROM clinic_doctor_profiles
        WHERE id = ${currentAppointment.doctorId}::uuid
        FOR UPDATE
      `)
      const appointment = await transaction.appointment.findUnique({
        where: { id: appointmentId.data },
      })

      if (!appointment) {
        return { error: 'Appointment not found.' as const, statusCode: 404 }
      }

      const callerClinicId = user.clinicId ?? DEFAULT_CLINIC_ID
      const apptClinicId = (appointment as { clinicId?: string }).clinicId
      if (apptClinicId && apptClinicId !== callerClinicId) {
        return { error: 'Appointment does not belong to your clinic.' as const, statusCode: 403 }
      }

      if (user.role === UserRole.PATIENT && appointment.patientId !== user.id) {
        return { error: 'You cannot update another patient appointment.' as const, statusCode: 403 }
      }

      if (user.role === UserRole.DOCTOR) {
        const doctor = await transaction.doctorProfile.findUnique({
          where: { userId: user.id },
          select: { id: true },
        })

        if (doctor?.id !== appointment.doctorId) {
          return { error: 'You cannot update another doctor appointment.' as const, statusCode: 403 }
        }
      }

      const previousStatus = appointment.status

      if (!isAllowedTransition(user.role, previousStatus, nextStatus)) {
        return { error: 'That status transition is not permitted.' as const, statusCode: 400 }
      }

      const now = new Date()
      let allocatedToken = appointment.tokenNumber
      if (nextStatus === AppointmentStatus.CONFIRMED && allocatedToken == null) {
        allocatedToken = await allocateNextTokenNumber(transaction, {
          clinicId: (appointment as { clinicId?: string }).clinicId ?? DEFAULT_CLINIC_ID,
          doctorId: appointment.doctorId,
          appointmentDate: appointment.appointmentDate,
        })
      }

      const updated = await transaction.appointment.update({
        where: { id: appointment.id },
        data: {
          status: nextStatus,
          ...(allocatedToken !== appointment.tokenNumber ? { tokenNumber: allocatedToken } : {}),
          ...(previousStatus === AppointmentStatus.PENDING && nextStatus === AppointmentStatus.CONFIRMED
            ? { confirmedAt: now, reservedUntil: null }
            : {}),
          ...(nextStatus === AppointmentStatus.IN_QUEUE ? { checkedInAt: appointment.checkedInAt ?? now } : {}),
          ...(nextStatus === AppointmentStatus.IN_CONSULTATION ? { consultationStartedAt: now } : {}),
          ...(nextStatus === AppointmentStatus.COMPLETED ? { completedAt: now } : {}),
        },
        select: {
          id: true,
          patientId: true,
          doctorId: true,
          specialtyId: true,
          appointmentDate: true,
          startTime: true,
          endTime: true,
          status: true,
          tokenNumber: true,
          patientGender: true,
          patientAge: true,
          patientMobile: true,
          healthIssue: true,
          estimatedStartTime: true,
          patient: { select: { id: true, firstName: true, lastName: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
        },
      })

      await recordAppointmentStateEvent(transaction, {
        clinicId: (appointment as { clinicId?: string }).clinicId ?? DEFAULT_CLINIC_ID,
        appointmentId: appointment.id,
        actorUserId: user.id,
        actorRole: user.role,
        eventType: `STATUS_${nextStatus}`,
        fromStatus: previousStatus,
        toStatus: nextStatus,
      })

      if (
        nextStatus === AppointmentStatus.IN_CONSULTATION
        && getClinicDateKey(appointment.appointmentDate, 'UTC') === getClinicDateKey(now, timeZone)
        && typeof (transaction as { doctorSession?: { upsert?: unknown } }).doctorSession?.upsert === 'function'
      ) {
        const apptClinicIdForSession = (appointment as { clinicId?: string }).clinicId ?? DEFAULT_CLINIC_ID
        const existingSession = await transaction.doctorSession.findUnique({
          where: { doctorId_sessionDate: { doctorId: appointment.doctorId, sessionDate: appointment.appointmentDate } },
        }).catch(() => null)
        if (!existingSession || existingSession.status === DoctorSessionStatus.NOT_STARTED || existingSession.status === DoctorSessionStatus.PAUSED) {
          await transaction.doctorSession.upsert({
            where: { doctorId_sessionDate: { doctorId: appointment.doctorId, sessionDate: appointment.appointmentDate } },
            create: {
              clinicId: apptClinicIdForSession,
              doctorId: appointment.doctorId,
              sessionDate: appointment.appointmentDate,
              status: DoctorSessionStatus.ONLINE,
              actualStartAt: now,
            },
            update: {
              status: DoctorSessionStatus.ONLINE,
              actualStartAt: existingSession?.actualStartAt ?? now,
              pausedAt: null,
            },
          }).catch(() => undefined)
        }
      }

      let patientPhone: string | null = null
      let patientWhatsappConsent = false
      if (previousStatus === AppointmentStatus.PENDING && nextStatus === AppointmentStatus.CONFIRMED) {
        const patientContact = await transaction.user.findUnique({
          where: { id: appointment.patientId },
          select: { phone: true, whatsappConsent: true },
        }).catch(() => null)
        patientPhone = patientContact?.phone ?? null
        patientWhatsappConsent = Boolean(patientContact?.whatsappConsent)
      }

      await updateQueueAfterStatusChange(
        transaction,
        appointment.doctorId,
        appointment.appointmentDate,
        previousStatus,
        nextStatus,
        { id: appointment.id, endTime: appointment.endTime, tokenNumber: appointment.tokenNumber },
      )

      return {
        appointment: updated,
        previousStatus,
        patientPhone,
        patientWhatsappConsent,
      }
    })

    if ('error' in result) {
      if (typeof result.statusCode !== 'number') {
        throw new Error('Status transition failed without an HTTP status code.')
      }

      response.status(result.statusCode).json({ error: result.error })
      return
    }

    if (result.previousStatus === AppointmentStatus.PENDING && result.appointment.status === AppointmentStatus.CONFIRMED) {
      try {
        const recipients = await resolveWhatsAppRecipients(prisma, {
          doctorId: result.appointment.doctorId,
          patientPhone: result.patientPhone,
          patientWhatsappConsent: result.patientWhatsappConsent,
          patientMobile: result.appointment.patientMobile,
        })
        if (recipients.length > 0) {
          const appointmentDateKey = result.appointment.appointmentDate.toISOString().slice(0, 10)
          const time24 = formatClinicTime(result.appointment.startTime, timeZone)
          const patientName = `${result.appointment.patient.firstName} ${result.appointment.patient.lastName}`.trim()
          const detailParts = [
            result.appointment.patientGender,
            result.appointment.patientAge ? `Age ${result.appointment.patientAge}` : null,
          ].filter(Boolean)
          const ageLabel = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : ''
          const doctorName = `${result.appointment.doctor.user.firstName} ${result.appointment.doctor.user.lastName}`.trim()
          const message = [
            'OP Booking Approved!',
            'Status: CONFIRMED',
            `Patient: ${patientName}${ageLabel}`,
            `Doctor: Dr. ${doctorName} (${result.appointment.specialty.name})`,
            `Date & Time: ${appointmentDateKey} at ${format12HourWhatsAppTime(time24)}`,
            `OP Token Number: #${result.appointment.tokenNumber}`,
            ...(result.appointment.healthIssue ? [`Health Issue: ${result.appointment.healthIssue}`] : []),
          ].join('\n')

          await dispatchDirectWhatsAppText(recipients, message, 'WhatsApp approval notification failed')
        }
      } catch (notificationError) {
        console.error(
          'WhatsApp approval notification error:',
          notificationError instanceof Error ? notificationError.message : 'unknown error',
        )
      }
    }

    response.json({ appointment: result.appointment })
  })

  router.post('/doctor/call-next', authenticate, async (request, response) => {
    const user = requireAuthUser(request)

    if (user.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can call the next patient.' })
      return
    }

    const todayKey = getClinicDateKey(new Date(), timeZone)
    const todayDate = appointmentDateValue(todayKey)

    const result = await prisma.$transaction(async (transaction) => {
      const doctor = await transaction.doctorProfile.findUnique({
        where: { userId: user.id },
        select: { id: true, user: { select: { firstName: true, lastName: true } } },
      })

      if (!doctor) {
        return { error: 'Doctor profile is not configured.' as const, statusCode: 403 }
      }

      await transaction.$queryRaw(Prisma.sql`
        SELECT id FROM clinic_doctor_profiles
        WHERE id = ${doctor.id}::uuid
        FOR UPDATE
      `)

      const activeConsult = typeof transaction.appointment?.findFirst === 'function'
        ? await transaction.appointment.findFirst({
          where: {
            doctorId: doctor.id,
            appointmentDate: todayDate,
            status: AppointmentStatus.IN_CONSULTATION,
          },
          select: { id: true, tokenNumber: true },
        }).catch(() => null)
        : null
      if (activeConsult) {
        return {
          error: `Token #${activeConsult.tokenNumber ?? ''} is currently in consultation. Complete that visit before calling the next patient.` as const,
          statusCode: 409,
        }
      }

      const candidates = await transaction.appointment.findMany({
        where: {
          doctorId: doctor.id,
          appointmentDate: todayDate,
          status: { in: [AppointmentStatus.IN_QUEUE, AppointmentStatus.CONFIRMED] },
        },
        select: {
          id: true,
          patientId: true,
          doctorId: true,
          specialtyId: true,
          appointmentDate: true,
          startTime: true,
          endTime: true,
          status: true,
          isEmergency: true,
          queuePosition: true,
          tokenNumber: true,
          dependantId: true,
          patientMobile: true,
          patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
          dependant: { select: { id: true, fullName: true, relationship: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
        },
        orderBy: [{ isEmergency: 'desc' }, { queuePosition: 'asc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
      })

      const sortByQueuePriority = (a: (typeof candidates)[number], b: (typeof candidates)[number]) => {
        const emgDiff = Number(Boolean(b.isEmergency)) - Number(Boolean(a.isEmergency))
        if (emgDiff !== 0) return emgDiff
        const aPos = a.queuePosition ?? Number.MAX_SAFE_INTEGER
        const bPos = b.queuePosition ?? Number.MAX_SAFE_INTEGER
        if (aPos !== bPos) return aPos - bPos
        const tDiff = new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
        if (tDiff !== 0) return tDiff
        return (a.tokenNumber ?? Number.MAX_SAFE_INTEGER) - (b.tokenNumber ?? Number.MAX_SAFE_INTEGER)
      }
      const inQueueOrdered = candidates.filter((e) => e.status === AppointmentStatus.IN_QUEUE).sort(sortByQueuePriority)
      const confirmedOrdered = candidates.filter((e) => e.status === AppointmentStatus.CONFIRMED).sort(sortByQueuePriority)

      const nextPatient = inQueueOrdered.find((e) => e.isEmergency)
        ?? inQueueOrdered[0]
        ?? confirmedOrdered.find((e) => e.isEmergency)
        ?? confirmedOrdered[0]

      if (!nextPatient) {
        return { error: 'No waiting or confirmed patients in today\'s queue.' as const, statusCode: 404 }
      }

      const appointment = nextPatient.status === AppointmentStatus.CONFIRMED
        ? await transaction.appointment.update({
          where: { id: nextPatient.id },
          data: { status: AppointmentStatus.IN_QUEUE },
          select: {
            id: true,
            patientId: true,
            doctorId: true,
            specialtyId: true,
            appointmentDate: true,
            startTime: true,
            endTime: true,
            status: true,
            isEmergency: true,
            tokenNumber: true,
            dependantId: true,
            patientMobile: true,
            patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
            dependant: { select: { id: true, fullName: true, relationship: true } },
            doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
            specialty: { select: { id: true, name: true } },
          },
        })
        : nextPatient

      await recalculateQueue(transaction, doctor.id, todayDate)
      return { appointment }
    })

    if ('error' in result) {
      response.status(result.statusCode ?? 404).json({ error: result.error })
      return
    }

    let whatsappSent = false
    let whatsappError: string | null = null
    try {
      const recipients = await resolveWhatsAppRecipients(prisma, {
        doctorId: result.appointment.doctorId,
        patientPhone: result.appointment.patient.phone,
        patientWhatsappConsent: result.appointment.patient.whatsappConsent,
        patientMobile: result.appointment.patientMobile,
      })

      if (recipients.length > 0) {
        const doctorName = `${result.appointment.doctor.user.firstName} ${result.appointment.doctor.user.lastName}`.trim()
        const patientName = (
          result.appointment.dependant?.fullName
          ?? `${result.appointment.patient.firstName} ${result.appointment.patient.lastName}`
        ).trim()
        const message = [
          `Hi ${patientName}, Dr. ${doctorName} (${result.appointment.specialty.name}) is ready to see you now.`,
          `Please proceed to the consultation room for OP Token Number #${result.appointment.tokenNumber}.`,
        ].join('\n')
        const delivery = await dispatchDirectWhatsAppText(recipients, message, 'WhatsApp call-next alert failed')
        whatsappSent = delivery.sentCount > 0
        whatsappError = delivery.lastError
      }
    } catch (notificationError) {
      whatsappError = notificationError instanceof Error ? notificationError.message : 'unknown error'
    }

    response.json({
      appointment: {
        ...result.appointment,
        patient: {
          id: result.appointment.patient.id,
          firstName: result.appointment.patient.firstName,
          lastName: result.appointment.patient.lastName,
        },
      },
      whatsappSent,
      ...(whatsappError ? { whatsappError } : {}),
    })
  })

  router.post('/appointments/:id/skip', authenticate, authorize(UserRole.DOCTOR, UserRole.STAFF, UserRole.ADMIN), async (request, response) => {
    const user = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.id)
    const body = z.object({ reason: z.string().trim().max(300).optional() }).safeParse(request.body ?? {})
    if (!parsedId.success || !body.success) {
      response.status(400).json({ error: 'Valid appointment id is required.' })
      return
    }
    const res = await skipQueueAppointment(prisma, {
      appointmentId: parsedId.data,
      actorUserId: user.id,
      actorRole: user.role,
      reason: body.data.reason,
      callerClinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
    })
    if ('error' in res) {
      response.status(res.statusCode ?? 400).json({ error: res.error })
      return
    }
    response.json(res)
  })

  router.post('/appointments/:id/requeue', authenticate, authorize(UserRole.DOCTOR, UserRole.STAFF, UserRole.ADMIN), async (request, response) => {
    const user = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.id)
    const body = z.object({
      reason: z.string().trim().max(300).optional(),
      priorityOverride: z.boolean().optional().default(false),
    }).safeParse(request.body ?? {})
    if (!parsedId.success || !body.success) {
      response.status(400).json({ error: 'Valid appointment id and requeue parameters are required.' })
      return
    }
    const res = await requeueAppointment(prisma, {
      appointmentId: parsedId.data,
      actorUserId: user.id,
      actorRole: user.role,
      reason: body.data.reason,
      priorityOverride: body.data.priorityOverride,
      callerClinicId: user.clinicId ?? DEFAULT_CLINIC_ID,
    })
    if ('error' in res) {
      response.status(res.statusCode ?? 400).json({ error: res.error })
      return
    }
    response.json(res)
  })

  router.get('/doctor/session/status', authenticate, authorize(UserRole.DOCTOR, UserRole.STAFF, UserRole.ADMIN), async (request, response) => {
    const user = requireAuthUser(request)
    let doctorId = typeof request.query.doctorId === 'string' ? request.query.doctorId : ''
    if (user.role === UserRole.DOCTOR) {
      const doctor = await prisma.doctorProfile.findUnique({ where: { userId: user.id }, select: { id: true } })
      if (!doctor) {
        response.status(403).json({ error: 'Doctor profile is not configured.' })
        return
      }
      doctorId = doctor.id
    }
    if (!z.string().uuid().safeParse(doctorId).success) {
      response.status(400).json({ error: 'Valid doctorId is required.' })
      return
    }
    const doctorProfile = await prisma.doctorProfile.findUnique({ where: { id: doctorId }, select: { id: true, clinicId: true } }).catch(() => null)
    if (doctorProfile && doctorProfile.clinicId && doctorProfile.clinicId !== (user.clinicId ?? DEFAULT_CLINIC_ID)) {
      response.status(403).json({ error: 'Doctor does not belong to your clinic.' })
      return
    }
    const todayKey = getClinicDateKey(new Date(), timeZone)
    const snapshot = await getDoctorSessionSnapshot(prisma, doctorId, appointmentDateValue(todayKey), new Date(), timeZone)
    response.json({ session: snapshot })
  })

  router.post('/doctor/session/status', authenticate, authorize(UserRole.DOCTOR, UserRole.ADMIN), async (request, response) => {
    const user = requireAuthUser(request)
    const parsed = z.object({
      status: z.enum(['NOT_STARTED', 'ONLINE', 'PAUSED', 'OFFLINE']),
      doctorId: z.string().uuid().optional(),
      sessionNote: z.string().trim().max(300).optional(),
    }).safeParse(request.body ?? {})

    if (!parsed.success) {
      response.status(400).json({ error: 'Valid session status (ONLINE, PAUSED, OFFLINE) is required.' })
      return
    }

    let doctorProfile: { id: string; clinicId?: string; specialtyId?: string } | null = null
    if (user.role === UserRole.DOCTOR) {
      doctorProfile = await prisma.doctorProfile.findUnique({
        where: { userId: user.id },
        select: { id: true, clinicId: true, specialtyId: true },
      })
    } else if (parsed.data.doctorId) {
      doctorProfile = await prisma.doctorProfile.findUnique({
        where: { id: parsed.data.doctorId },
        select: { id: true, clinicId: true, specialtyId: true },
      })
    }

    if (!doctorProfile) {
      response.status(404).json({ error: 'Doctor profile not found.' })
      return
    }
    if (doctorProfile.clinicId && doctorProfile.clinicId !== (user.clinicId ?? DEFAULT_CLINIC_ID)) {
      response.status(403).json({ error: 'Doctor belongs to a different clinic.' })
      return
    }

    const now = new Date()
    const todayKey = getClinicDateKey(now, timeZone)
    const todayDate = appointmentDateValue(todayKey)
    const clinicId = doctorProfile.clinicId ?? user.clinicId ?? DEFAULT_CLINIC_ID
    const weekday = getClinicWeekday(todayKey)

    const sessionResult = await prisma.$transaction(async (tx) => {
      const schedule = await tx.doctorSchedule?.findUnique?.({
        where: { doctorId_dayOfWeek: { doctorId: doctorProfile!.id, dayOfWeek: weekday } },
      }).catch(() => null)

      let scheduledStartAt: Date | null = null
      if (schedule?.startTime) {
        const hhmm = `${String(schedule.startTime.getUTCHours()).padStart(2, '0')}:${String(schedule.startTime.getUTCMinutes()).padStart(2, '0')}`
        scheduledStartAt = localTimeToUtc(todayKey, hhmm, timeZone)
      }

      const existingSession = await tx.doctorSession?.findUnique?.({
        where: { doctorId_sessionDate: { doctorId: doctorProfile!.id, sessionDate: todayDate } },
      }).catch(() => null)

      if (existingSession?.status === DoctorSessionStatus.CANCELLED) {
        return { error: 'Session was cancelled by administrator for today.' as const, statusCode: 409 as const }
      }

      let totalPausedMinutes = existingSession?.totalPausedMinutes ?? 0
      if (existingSession?.status === DoctorSessionStatus.PAUSED && existingSession.pausedAt && parsed.data.status === 'ONLINE') {
        totalPausedMinutes += Math.max(1, Math.ceil((now.getTime() - existingSession.pausedAt.getTime()) / 60_000))
      }

      const nextStatus = parsed.data.status as DoctorSessionStatus
      const nextActualStart = nextStatus === DoctorSessionStatus.ONLINE
        ? (existingSession?.actualStartAt ?? now)
        : existingSession?.actualStartAt ?? null

      if (typeof tx.doctorSession?.upsert === 'function') {
        await tx.doctorSession.upsert({
          where: { doctorId_sessionDate: { doctorId: doctorProfile!.id, sessionDate: todayDate } },
          create: {
            clinicId,
            doctorId: doctorProfile!.id,
            sessionDate: todayDate,
            status: nextStatus,
            scheduledStartAt,
            actualStartAt: nextActualStart,
            pausedAt: nextStatus === DoctorSessionStatus.PAUSED ? now : null,
            endedAt: nextStatus === DoctorSessionStatus.OFFLINE ? now : null,
            totalPausedMinutes,
            sessionNote: parsed.data.sessionNote ?? null,
          },
          update: {
            status: nextStatus,
            ...(scheduledStartAt ? { scheduledStartAt } : {}),
            ...(nextActualStart ? { actualStartAt: nextActualStart } : {}),
            pausedAt: nextStatus === DoctorSessionStatus.PAUSED ? now : null,
            ...(nextStatus === DoctorSessionStatus.OFFLINE ? { endedAt: now } : { endedAt: null }),
            totalPausedMinutes,
            ...(parsed.data.sessionNote !== undefined ? { sessionNote: parsed.data.sessionNote } : {}),
          },
        })
      }

      await recalculateQueue(tx, doctorProfile!.id, todayDate, now)
      await recordAuditLog(tx, {
        clinicId,
        actorUserId: user.id,
        actorRole: user.role,
        action: 'DOCTOR_SESSION_STATUS_CHANGED',
        resourceType: 'DoctorSession',
        resourceId: `${doctorProfile!.id}:${todayKey}`,
        summary: `Session changed to ${nextStatus}`,
      })

      return { ok: true as const }
    })

    if ('error' in sessionResult) {
      response.status(sessionResult.statusCode ?? 400).json({ error: sessionResult.error })
      return
    }

    const session = await getDoctorSessionSnapshot(prisma, doctorProfile.id, todayDate, now, timeZone)
    response.json({ session })
  })

  router.get('/doctors/me', authenticate, async (request, response) => {
    if (request.authUser!.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can view their doctor profile.' })
      return
    }

    const doctor = await prisma.doctorProfile.findUnique({
      where: { userId: request.authUser!.id },
      select: {
        id: true,
        isAvailable: true,
        specialty: { select: { id: true, name: true } },
        schedules: {
          select: {
            dayOfWeek: true,
            startTime: true,
            endTime: true,
            breakStart: true,
            breakEnd: true,
            slotDurationMinutes: true,
          },
          orderBy: { dayOfWeek: 'asc' },
        },
      },
    })

    if (!doctor) {
      response.status(404).json({ error: 'Doctor profile is not configured.' })
      return
    }

    response.json({ doctor })
  })

  async function upsertDoctorRecord(
    userId: string,
    payload: z.infer<typeof medicalRecordSchema>,
  ) {
    return prisma.$transaction(async (transaction) => {
      const doctor = await transaction.doctorProfile.findUnique({
        where: { userId },
        select: { id: true },
      })

      if (!doctor) {
        return { error: 'Doctor profile is not configured.' as const, statusCode: 403 }
      }

      const initialAppointment = await transaction.appointment.findUnique({
        where: { id: payload.appointmentId },
        select: { id: true, doctorId: true },
      })

      if (!initialAppointment) {
        return { error: 'Appointment not found.' as const, statusCode: 404 }
      }

      if (initialAppointment.doctorId !== doctor.id) {
        return { error: 'You cannot save a record for another doctor appointment.' as const, statusCode: 403 }
      }

      await transaction.$queryRaw(Prisma.sql`
        SELECT id FROM clinic_doctor_profiles
        WHERE id = ${doctor.id}::uuid
        FOR UPDATE
      `)
      const appointment = await transaction.appointment.findUnique({
        where: { id: payload.appointmentId },
        select: {
          id: true,
          doctorId: true,
          patientId: true,
          appointmentDate: true,
          endTime: true,
          status: true,
          tokenNumber: true,
        },
      })

      if (!appointment) {
        return { error: 'Appointment not found.' as const, statusCode: 404 }
      }

      if (
        appointment.status !== AppointmentStatus.IN_CONSULTATION
        && appointment.status !== AppointmentStatus.COMPLETED
      ) {
        return { error: 'A visit record can only be saved during or after a consultation.' as const, statusCode: 409 }
      }

      const existingRecord = await transaction.medicalHistory.findUnique({
        where: { appointmentId: appointment.id },
        select: { id: true },
      })

      if (existingRecord && appointment.status !== AppointmentStatus.COMPLETED) {
        return { error: 'A visit record already exists for this appointment.' as const, statusCode: 409 }
      }

      const previousRecord = await transaction.medicalHistory.findFirst({
        where: {
          patientId: appointment.patientId,
          appointmentId: { not: appointment.id },
          createdAt: { gte: new Date(Date.now() - returningPatientWindowMs) },
        },
        select: { id: true },
      })
      const recordData = {
        symptoms: payload.symptoms,
        diagnosis: payload.diagnosis,
        prescriptions: payload.prescriptions,
        notes: payload.notes,
        followUpDate: payload.followUpDate
          ? appointmentDateValue(payload.followUpDate)
          : null,
      }
      const recordSelect = {
        id: true,
        appointmentId: true,
        patientId: true,
        doctorId: true,
        symptoms: true,
        diagnosis: true,
        prescriptions: true,
        notes: true,
        followUpDate: true,
        createdAt: true,
      } as const
      const record = existingRecord
        ? await transaction.medicalHistory.update({
          where: { appointmentId: appointment.id },
          data: recordData,
          select: recordSelect,
        })
        : await transaction.medicalHistory.create({
          data: {
            appointmentId: appointment.id,
            doctorId: appointment.doctorId,
            patientId: appointment.patientId,
            ...recordData,
          },
          select: recordSelect,
        })

      let updatedAppointment: { id: string; status: AppointmentStatus } = {
        id: appointment.id,
        status: appointment.status,
      }

      if (appointment.status === AppointmentStatus.IN_CONSULTATION) {
        updatedAppointment = await transaction.appointment.update({
          where: { id: appointment.id },
          data: { status: AppointmentStatus.COMPLETED },
          select: { id: true, status: true },
        })

        await updateQueueAfterStatusChange(
          transaction,
          appointment.doctorId,
          appointment.appointmentDate,
          appointment.status,
          AppointmentStatus.COMPLETED,
          { id: appointment.id, endTime: appointment.endTime, tokenNumber: appointment.tokenNumber },
        )
      }

      return {
        record,
        appointment: updatedAppointment,
        returningPatient: Boolean(previousRecord),
        wasUpdate: Boolean(existingRecord),
      }
    })
  }

  router.post('/doctor/records', authenticate, async (request, response) => {
    const user = requireAuthUser(request)

    if (user.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can save visit records.' })
      return
    }

    const parsed = medicalRecordSchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid visit record.', details: parsed.error.flatten() })
      return
    }

    const result = await upsertDoctorRecord(user.id, parsed.data)

    if ('error' in result) {
      if (typeof result.statusCode !== 'number') {
        throw new Error('Visit record request failed without an HTTP status code.')
      }

      response.status(result.statusCode).json({ error: result.error })
      return
    }

    response.status(result.wasUpdate ? 200 : 201).json(result)
  })

  router.put('/doctor/records/:appointmentId', authenticate, async (request, response) => {
    const user = requireAuthUser(request)

    if (user.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can update visit records.' })
      return
    }

    const parsed = medicalRecordSchema.safeParse({
      ...request.body,
      appointmentId: request.params.appointmentId,
    })

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid visit record.', details: parsed.error.flatten() })
      return
    }

    const result = await upsertDoctorRecord(user.id, parsed.data)

    if ('error' in result) {
      if (typeof result.statusCode !== 'number') {
        throw new Error('Visit record request failed without an HTTP status code.')
      }

      response.status(result.statusCode).json({ error: result.error })
      return
    }

    response.status(200).json(result)
  })

  router.get('/doctor/patient-history/:patientId', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const patientId = z.string().uuid().safeParse(request.params.patientId)

    if (user.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can view patient history.' })
      return
    }

    if (!patientId.success) {
      response.status(400).json({ error: 'A valid patient id is required.' })
      return
    }

    const doctor = await prisma.doctorProfile.findUnique({
      where: { userId: user.id },
      select: { id: true, clinicId: true },
    })

    if (!doctor) {
      response.status(403).json({ error: 'Doctor profile is not configured.' })
      return
    }

    const hasAppointment = await prisma.appointment.findFirst({
      where: {
        patientId: patientId.data,
        doctorId: doctor.id,
        status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
      },
      select: { id: true, clinicId: true },
    })

    if (!hasAppointment) {
      response.status(404).json({ error: 'Patient history is not available.' })
      return
    }

    const docClinicId = doctor.clinicId ?? user.clinicId ?? DEFAULT_CLINIC_ID
    const apptClinicId = hasAppointment.clinicId ?? DEFAULT_CLINIC_ID
    if (docClinicId !== apptClinicId) {
      response.status(403).json({ error: 'Cross-clinic medical history access is denied.' })
      return
    }

    await recordAuditLog(prisma, {
      clinicId: docClinicId,
      actorUserId: user.id,
      actorRole: user.role,
      action: 'PATIENT_HISTORY_VIEWED',
      resourceType: 'User',
      resourceId: patientId.data,
      summary: 'Doctor accessed patient visit history.',
    })

    const records = await prisma.medicalHistory.findMany({
      where: { patientId: patientId.data },
      select: {
        id: true,
        symptoms: true,
        diagnosis: true,
        prescriptions: true,
        notes: true,
        followUpDate: true,
        createdAt: true,
        appointment: { select: { appointmentDate: true } },
        doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    })

    response.json({ records })
  })

  router.get('/doctor/export', authenticate, async (request, response) => {
    const user = requireAuthUser(request)

    if (user.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can export visit records.' })
      return
    }

    const doctor = await prisma.doctorProfile.findUnique({
      where: { userId: user.id },
      select: { id: true },
    })

    if (!doctor) {
      response.status(403).json({ error: 'Doctor profile is not configured.' })
      return
    }

    const records = await prisma.medicalHistory.findMany({
      where: { doctorId: doctor.id },
      select: {
        symptoms: true,
        diagnosis: true,
        prescriptions: true,
        notes: true,
        followUpDate: true,
        createdAt: true,
        appointment: {
          select: {
            appointmentDate: true,
            tokenNumber: true,
            isEmergency: true,
            patientGender: true,
            patientAge: true,
            healthIssue: true,
            vitals: true,
            dependant: { select: { fullName: true } },
            patient: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    })
    const rows = [
      ['visit_date', 'patient_name', 'symptoms', 'diagnosis', 'prescriptions', 'notes', 'follow_up_date', 'recorded_at', 'token_number', 'patient_age', 'reported_issue', 'patient_gender', 'is_emergency', 'vitals'],
      ...records.map((record) => [
        record.appointment.appointmentDate.toISOString().slice(0, 10),
        record.appointment.dependant?.fullName ?? `${record.appointment.patient.firstName} ${record.appointment.patient.lastName}`,
        record.symptoms,
        record.diagnosis,
        record.prescriptions ?? '',
        record.notes ?? '',
        record.followUpDate?.toISOString().slice(0, 10) ?? '',
        record.createdAt.toISOString(),
        String(record.appointment.tokenNumber ?? ''),
        record.appointment.patientAge ? String(record.appointment.patientAge) : '',
        record.appointment.healthIssue ?? '',
        record.appointment.patientGender ?? '',
        record.appointment.isEmergency ? 'YES' : 'NO',
        record.appointment.vitals ?? '',
      ]),
    ]
    const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`

    response
      .type('text/csv')
      .attachment(`clinic-visit-history-${getClinicDateKey(new Date(), timeZone)}.csv`)
      .send(csv)
  })

  router.get('/queue/today', authenticate, async (request, response) => {
    if (
      request.authUser!.role !== UserRole.DOCTOR
      && request.authUser!.role !== UserRole.STAFF
      && request.authUser!.role !== UserRole.ADMIN
    ) {
      response.status(403).json({ error: 'Only clinic staff can view the live queue.' })
      return
    }

    let date = getClinicDateKey(new Date(), timeZone)

    if (request.query.date !== undefined) {
      const parsedDate = dateSchema.safeParse(request.query.date)

      if (!parsedDate.success || !isWithinBookingWindow(parsedDate.data)) {
        response.status(400).json({ error: 'date must be from today through the next 90 days.' })
        return
      }

      date = parsedDate.data
    }

    const doctorIdQuery = request.query.doctorId
    const isDoctorRole = request.authUser!.role === UserRole.DOCTOR
    const callerClinicId = request.authUser!.clinicId ?? DEFAULT_CLINIC_ID
    const allowedQueueStatusesForRole = isDoctorRole
      ? activeConsultationQueueStatuses
      : activeAppointmentStatuses
    const where: Prisma.AppointmentWhereInput = {
      clinicId: callerClinicId,
      appointmentDate: appointmentDateValue(date),
      status: { in: allowedQueueStatusesForRole },
    }

    if (isDoctorRole) {
      const doctor = await prisma.doctorProfile.findUnique({
        where: { userId: request.authUser!.id },
        select: { id: true },
      })

      if (!doctor) {
        response.status(403).json({ error: 'Doctor profile is not configured.' })
        return
      }

      where.doctorId = doctor.id
    } else if (doctorIdQuery !== undefined) {
      const parsedDoctorId = z.string().uuid().safeParse(doctorIdQuery)

      if (!parsedDoctorId.success) {
        response.status(400).json({ error: 'doctorId must be a UUID.' })
        return
      }

      where.doctorId = parsedDoctorId.data
    }

    const queueSelect = {
      id: true,
      patientId: true,
      doctorId: true,
      specialtyId: true,
      appointmentDate: true,
      startTime: true,
      endTime: true,
      status: true,
      source: true,
      isEmergency: true,
      tokenNumber: true,
      queuePosition: true,
      requeueCount: true,
      graceExpiresAt: true,
      disruptionStatus: true,
      disruptionReason: true,
      consultationStartedAt: true,
      dependantId: true,
      patientGender: true,
      patientAge: true,
      patientMobile: true,
      healthIssue: true,
      vitals: true,
      estimatedStartTime: true,
      etaRangeMin: true,
      etaRangeMax: true,
      etaUpdatedAt: true,
      consultationFeePaise: true,
      paymentStatus: true,
      patient: { select: { id: true, firstName: true, lastName: true } },
      dependant: { select: { id: true, fullName: true, relationship: true, age: true, gender: true } },
      doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { id: true, name: true } },
      medicalHistory: {
        select: {
          id: true,
          symptoms: true,
          diagnosis: true,
          prescriptions: true,
          notes: true,
          followUpDate: true,
          createdAt: true,
        },
      },
    } as const

    const upcomingWhere: Prisma.AppointmentWhereInput = {
      clinicId: callerClinicId,
      appointmentDate: { gt: appointmentDateValue(getClinicDateKey(new Date(), timeZone)) },
      status: { in: allowedQueueStatusesForRole },
      ...(where.doctorId ? { doctorId: where.doctorId } : {}),
    }

    const [todayAppointments, upcomingAppointments] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          ...where,
          status: { in: [...allowedQueueStatusesForRole, AppointmentStatus.COMPLETED] },
        },
        select: {
          ...queueSelect,
          updatedAt: true,
        },
        orderBy: [{ doctorId: 'asc' }, { isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
      }),
      prisma.appointment.findMany({
        where: upcomingWhere,
        select: queueSelect,
        orderBy: [{ appointmentDate: 'asc' }, { isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
        take: 50,
      }),
    ])
    const now = new Date()
    const appointments = []
    const pendingHolds = []
    const completedRaw = []
    for (const appointment of todayAppointments) {
      if (appointment.status === AppointmentStatus.COMPLETED) {
        completedRaw.push(appointment)
      } else if (appointment.status === AppointmentStatus.PENDING) {
        // Keep unpaid PENDING payment holds strictly OUT of the active clinical queue!
        const { updatedAt: _updatedAt, ...rest } = appointment
        pendingHolds.push(rest)
      } else {
        const { updatedAt: _updatedAt, ...rest } = appointment
        appointments.push(rest)
      }
    }
    appointments.sort(
      (a, b) => Number(Boolean(b.isEmergency)) - Number(Boolean(a.isEmergency))
        || (a.queuePosition ?? Number.MAX_SAFE_INTEGER) - (b.queuePosition ?? Number.MAX_SAFE_INTEGER)
        || new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
        || (a.tokenNumber ?? Number.MAX_SAFE_INTEGER) - (b.tokenNumber ?? Number.MAX_SAFE_INTEGER),
    )
    completedRaw.sort(
      (a, b) => (b.updatedAt?.getTime?.() ?? 0) - (a.updatedAt?.getTime?.() ?? 0) || (a.tokenNumber ?? 0) - (b.tokenNumber ?? 0),
    )
    const completedVisits = completedRaw.map(({ updatedAt: _updatedAt, ...rest }) => rest)

    // Compute ONE shared server-derived ETA/attendance projection per doctor so Doctor, Reception, Admin & Patient stay synchronized
    const dateVal = appointmentDateValue(date)
    const projectionByDoctor = new Map<string, Awaited<ReturnType<typeof computeDoctorQueueProjection>>>()
    if (typeof prisma.doctorProfile?.findUnique === 'function') {
      const doctorIds = Array.from(new Set([
        ...(typeof where.doctorId === 'string' ? [where.doctorId] : []),
        ...appointments.map((a) => a.doctorId ?? a.doctor?.id).filter(Boolean),
      ]))
      for (const dId of doctorIds) {
        const proj = await computeDoctorQueueProjection(prisma, dId, dateVal, now, timeZone).catch(() => null)
        if (proj) projectionByDoctor.set(dId, proj)
      }
    }

    const queue = appointments.map((appointment) => {
      const dId = appointment.doctorId ?? appointment.doctor?.id
      const proj = dId ? projectionByDoctor.get(dId)?.entriesById.get(appointment.id) : undefined
      const fallbackWait = appointment.estimatedStartTime
        ? Math.max(0, Math.ceil((appointment.estimatedStartTime.getTime() - now.getTime()) / 60_000))
        : null
      return {
        ...appointment,
        queuePosition: proj?.queuePosition ?? appointment.queuePosition ?? null,
        waitMinutes: proj ? proj.waitMinutes : fallbackWait,
        estimatedStartTime: proj?.estimatedStartTime ?? appointment.estimatedStartTime,
        etaRangeMin: proj?.etaRangeMin ?? appointment.etaRangeMin ?? null,
        etaRangeMax: proj?.etaRangeMax ?? appointment.etaRangeMax ?? null,
        etaUpdatedAt: proj?.etaUpdatedAt?.toISOString() ?? appointment.etaUpdatedAt?.toISOString() ?? null,
      }
    })
    const upcomingQueueBase = upcomingAppointments
      .filter((entry) => entry.status !== AppointmentStatus.PENDING)
      .map((appointment) => ({
        ...appointment,
        waitMinutes: null,
      }))
    const upcomingPendingHolds = upcomingAppointments.filter((entry) => entry.status === AppointmentStatus.PENDING)

    const latestPaymentByAppointmentId = new Map<string, {
      id: string
      transactionId: string | null
      providerPaymentId: string | null
      paymentMethod: string
      status: string
      receiptNumber: string | null
      lastReconciledAt: Date | null
    }>()
    const allQueueIds = [...queue, ...pendingHolds, ...upcomingQueueBase, ...upcomingPendingHolds].map((entry) => entry.id)
    if (allQueueIds.length > 0 && typeof prisma.payment?.findMany === 'function') {
      const paymentRows = await prisma.payment.findMany({
        where: { appointmentId: { in: allQueueIds } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          appointmentId: true,
          transactionId: true,
          providerPaymentId: true,
          receiptNumber: true,
          paymentMethod: true,
          status: true,
          lastReconciledAt: true,
        },
      })
      for (const payRow of paymentRows) {
        if (!latestPaymentByAppointmentId.has(payRow.appointmentId)) {
          latestPaymentByAppointmentId.set(payRow.appointmentId, {
            id: payRow.id,
            transactionId: payRow.transactionId ?? null,
            providerPaymentId: payRow.providerPaymentId ?? null,
            receiptNumber: payRow.receiptNumber ?? null,
            paymentMethod: payRow.paymentMethod,
            status: payRow.status,
            lastReconciledAt: payRow.lastReconciledAt ?? null,
          })
        }
      }
    }

    const doctorSessions: Record<string, Awaited<ReturnType<typeof getDoctorSessionSnapshot>>> = {}
    for (const [dId, proj] of projectionByDoctor.entries()) {
      doctorSessions[dId] = proj.doctorSession
    }

    response.json({
      date,
      queue: queue.map((entry) => ({
        ...entry,
        latestPayment: latestPaymentByAppointmentId.get(entry.id) ?? null,
      })),
      ...(!isDoctorRole
        ? {
          pendingHolds: [...pendingHolds, ...upcomingPendingHolds].map((entry) => ({
            ...entry,
            latestPayment: latestPaymentByAppointmentId.get(entry.id) ?? null,
          })),
        }
        : {}),
      doctorSessions,
      completedVisits,
      upcomingQueue: upcomingQueueBase.map((entry) => ({
        ...entry,
        latestPayment: latestPaymentByAppointmentId.get(entry.id) ?? null,
      })),
      refreshedAt: now.toISOString(),
      timeZone,
    })
  })

  router.patch('/doctors/me/availability', authenticate, async (request, response) => {
    if (request.authUser!.role !== UserRole.DOCTOR) {
      response.status(403).json({ error: 'Only doctors can update their availability.' })
      return
    }

    const parsed = z.object({ isAvailable: z.boolean() }).safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'isAvailable must be a boolean.' })
      return
    }

    const doctor = await prisma.doctorProfile.update({
      where: { userId: request.authUser!.id },
      data: { isAvailable: parsed.data.isAvailable },
      select: { id: true, isAvailable: true },
    })
    response.json({ doctor })
  })

  router.get('/help-desk', authenticate, authorize(UserRole.ADMIN, UserRole.STAFF), async (request, response) => {
    const clinicId = requireAuthUser(request).clinicId || DEFAULT_CLINIC_ID
    const scopeByClinic = clinicId !== DEFAULT_CLINIC_ID || typeof (prisma as { clinic?: { findUnique?: unknown } }).clinic?.findUnique === 'function'
    const tickets = typeof prisma.helpDeskTicket?.findMany === 'function'
      ? await prisma.helpDeskTicket.findMany({
        where: scopeByClinic ? { clinicId } : undefined,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        take: 50,
      })
      : []

    response.json({ tickets })
  })

  router.patch('/help-desk/:id/resolve', authenticate, authorize(UserRole.ADMIN, UserRole.STAFF), async (request, response) => {
    const clinicId = requireAuthUser(request).clinicId || DEFAULT_CLINIC_ID
    const parsedTicketId = z.string().uuid().safeParse(request.params.id)
    if (!parsedTicketId.success) {
      response.status(400).json({ error: 'Invalid help desk ticket id.' })
      return
    }
    const ticketId = parsedTicketId.data
    const ticket = await prisma.helpDeskTicket.findUnique({ where: { id: ticketId } }) as { id: string; phone: string; clinicId?: string } | null

    if (!ticket) {
      response.status(404).json({ error: 'Help desk ticket not found.' })
      return
    }
    if (ticket.clinicId && ticket.clinicId !== clinicId) {
      response.status(403).json({ error: 'Help desk ticket belongs to a different clinic.' })
      return
    }

    const updated = await prisma.helpDeskTicket.update({
      where: { id: ticketId },
      data: {
        status: 'RESOLVED',
        resolvedAt: new Date(),
        resolvedByUserId: request.authUser!.id,
      },
    })

    if (typeof prisma.whatsAppBookingSession?.updateMany === 'function') {
      await prisma.whatsAppBookingSession.updateMany({
        where: { phone: ticket.phone, step: 'HELP_DESK' },
        data: { step: 'IDLE', lastPromptAt: new Date() },
      })
    }

    response.json({ ticket: updated })
  })

  return router
}
