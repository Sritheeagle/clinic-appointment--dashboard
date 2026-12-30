import {
  AppointmentStatus,
  BookingSource,
  DoctorSessionStatus,
  PaymentStatus,
  Prisma,
  type PrismaClient,
} from './generated/prisma/client.js'
import { recordAppointmentStateEvent, resolveClinicPolicy } from './audit.js'
import { DEFAULT_CLINIC_ID } from './config.js'
import { getConsultationFeePaise } from './payments.js'
import { enqueueBookingConfirmation } from './queue.js'
import { sanitizePlainText } from './security.js'
import { appointmentDateValue, generateAvailableSlots } from './slots.js'
import { getClinicWeekday } from './time.js'
import { allocateNextTokenNumber } from './token-allocator.js'

export { allocateNextTokenNumber }

export type CreateAppointmentInput = {
  clinicId?: string
  patientId: string
  patientProfileId?: string | null
  doctorId: string
  specialtyId: string
  appointmentDate: string
  requestedStart: Date
  timeZone: string
  status?: typeof AppointmentStatus.CONFIRMED | typeof AppointmentStatus.PENDING
  source?: BookingSource
  explicitSlotRequested?: boolean
  idempotencyKey?: string | null
  isEmergency?: boolean
  dependantId?: string | null
  patientGender?: string | null
  patientAge?: number | null
  patientMobile?: string | null
  healthIssue?: string | null
  vitals?: string | null
  consultationFeePaise?: number | null
  paymentStatus?: PaymentStatus | null
  actorUserId?: string | null
  actorRole?: string | null
}

export async function expireStalePendingReservations(
  transaction: Prisma.TransactionClient,
  {
    doctorId,
    appointmentDate,
    now = new Date(),
  }: {
    doctorId: string
    appointmentDate: Date
    now?: Date
  },
) {
  if (typeof transaction.appointment?.updateMany !== 'function' || typeof transaction.appointment?.findMany !== 'function') {
    return 0
  }

  const stale = await transaction.appointment.findMany({
    where: {
      doctorId,
      appointmentDate,
      status: AppointmentStatus.PENDING,
      reservedUntil: { lt: now },
      NOT: {
        paymentStatus: { in: [PaymentStatus.CAPTURED, PaymentStatus.CASH_COLLECTED, PaymentStatus.WAIVED] },
      },
    },
    select: { id: true },
  })

  if (!Array.isArray(stale) || stale.length === 0) {
    return 0
  }

  const staleIds = stale.map((entry) => entry.id).filter(Boolean)
  if (staleIds.length === 0) {
    return 0
  }

  await transaction.appointment.updateMany({
    where: { id: { in: staleIds } },
    data: { status: AppointmentStatus.CANCELLED, paymentStatus: PaymentStatus.EXPIRED },
  })

  if (typeof (transaction as { payment?: { updateMany?: (args: unknown) => Promise<unknown> } }).payment?.updateMany === 'function') {
    await (transaction as PrismaClient).payment.updateMany({
      where: {
        appointmentId: { in: staleIds },
        status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] },
      },
      data: {
        status: PaymentStatus.EXPIRED,
        failureReason: 'Reservation hold expired before payment completion',
      },
    }).catch(() => undefined)
  }

  return staleIds.length
}

/**
 * Authoritative booking engine shared by Web, WhatsApp, Reception/Phone, and Walk-in channels.
 * Enforces doctor row locking, session cancellation checks, idempotency, capacity checks, and token allocation rules.
 */
export async function createConfirmedAppointment(
  prisma: PrismaClient,
  input: CreateAppointmentInput,
) {
  const {
    clinicId = DEFAULT_CLINIC_ID,
    patientId,
    patientProfileId = null,
    doctorId,
    specialtyId,
    appointmentDate,
    requestedStart,
    timeZone,
    status = AppointmentStatus.CONFIRMED,
    source = BookingSource.WEB,
    explicitSlotRequested = true,
    idempotencyKey = null,
    isEmergency = false,
    dependantId = null,
    patientGender = null,
    patientAge = null,
    patientMobile = null,
    healthIssue = null,
    vitals = null,
    consultationFeePaise = null,
    paymentStatus = null,
    actorUserId = null,
    actorRole = null,
  } = input

  const appointmentSelect = {
    id: true,
    clinicId: true,
    patientId: true,
    patientProfileId: true,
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
    reservedUntil: true,
    confirmedAt: true,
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
    patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
    dependant: { select: { id: true, fullName: true, relationship: true, age: true, gender: true } },
    doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
    specialty: { select: { id: true, name: true } },
  } as const

  const cleanIdempotencyKey = idempotencyKey ? sanitizePlainText(idempotencyKey, 128) : null
  if (cleanIdempotencyKey && typeof prisma.appointment?.findUnique === 'function') {
    const existingByIdem = await prisma.appointment.findUnique({
      where: { idempotencyKey: cleanIdempotencyKey },
      select: appointmentSelect,
    }).catch(() => null)
    if (existingByIdem) {
      return { appointment: existingByIdem, reused: true, notificationQueued: false }
    }
  }

  if (isEmergency) {
    return {
      error: 'Paid/priority emergency booking is disabled. Direct patients immediately to call 108 / 112 or report to the Carepoint Emergency / Triage Desk — no booking or online payment required.' as const,
    }
  }

  const now = new Date()

  return prisma.$transaction(async (transaction) => {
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
      return { error: 'The selected doctor is not available for this specialty.' as const }
    }

    const doctorClinicId = (doctor as { clinicId?: string }).clinicId
    const specialtyClinicId = (doctor.specialty as { clinicId?: string } | null)?.clinicId
    if ((doctorClinicId && clinicId && doctorClinicId !== clinicId) || (specialtyClinicId && clinicId && specialtyClinicId !== clinicId)) {
      return { error: 'The selected doctor or specialty does not belong to your clinic.' as const }
    }

    const effectiveClinicId = doctorClinicId || clinicId || DEFAULT_CLINIC_ID
    const policy = await resolveClinicPolicy(transaction as unknown as PrismaClient, effectiveClinicId)
    const schedule = doctor.schedules[0]
    const dateValue = appointmentDateValue(appointmentDate)

    // Block bookings on sessions cancelled by clinic admin
    const doctorSessionClient = (transaction as {
      doctorSession?: { findUnique?: (args: unknown) => Promise<{ status?: DoctorSessionStatus; cancellationReason?: string | null } | null> }
    }).doctorSession
    if (typeof doctorSessionClient?.findUnique === 'function') {
      const daySession = await doctorSessionClient.findUnique({
        where: { doctorId_sessionDate: { doctorId, sessionDate: dateValue } },
      }).catch(() => null)
      if (daySession?.status === DoctorSessionStatus.CANCELLED) {
        return {
          error: (daySession.cancellationReason
            ? `This doctor session is cancelled: ${daySession.cancellationReason}`
            : 'This doctor session has been cancelled by clinic administration.') as string,
        }
      }
    }

    // Expire overdue unpaid holds before evaluating slot availability
    await expireStalePendingReservations(transaction, { doctorId, appointmentDate: dateValue, now })

    let effectiveStart = requestedStart
    let slotEndTime: Date
    let isUnreservedWalkIn = false

    if (source === BookingSource.WALKIN && !explicitSlotRequested) {
      // Unreserved walk-in desk queue uses distinct clinic-configured daily capacity and NEVER steals scheduled slots.
      const existingWalkInsCount = typeof transaction.appointment?.count === 'function'
        ? await transaction.appointment.count({
          where: {
            clinicId: effectiveClinicId,
            doctorId,
            appointmentDate: dateValue,
            isUnreservedWalkIn: true,
            status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
          },
        }).catch(() => 0)
        : 0

      if (existingWalkInsCount >= policy.walkInDailyCapacity) {
        return {
          error: `Dedicated walk-in queue capacity (${policy.walkInDailyCapacity}) is full for this doctor session. Select an available reserved time slot instead.` as const,
        }
      }

      isUnreservedWalkIn = true
      const durationMinutes = schedule
        ? Math.max(5, schedule.slotDurationMinutes || doctor.averageConsultationMinutes || 15)
        : Math.max(5, doctor.averageConsultationMinutes || 15)

      const existingToday = await transaction.appointment.findMany({
        where: {
          doctorId,
          appointmentDate: dateValue,
          status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
        },
        select: { startTime: true },
      })
      const occupiedMs = new Set(existingToday.map((item) => new Date(item.startTime).getTime()))
      while (occupiedMs.has(effectiveStart.getTime())) {
        effectiveStart = new Date(effectiveStart.getTime() + 1_000)
      }

      slotEndTime = new Date(effectiveStart.getTime() + durationMinutes * 60_000)
    } else {
      if (!schedule) {
        return { error: 'The doctor does not have a schedule for that day.' as const }
      }

      const rawBookedAppointments = await transaction.appointment.findMany({
        where: {
          doctorId,
          appointmentDate: dateValue,
          status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
        },
        select: { startTime: true, endTime: true, isUnreservedWalkIn: true },
      })
      const bookedAppointments = rawBookedAppointments.filter(
        (existing) => !(existing as { isUnreservedWalkIn?: boolean }).isUnreservedWalkIn,
      )
      const availableSlots = generateAvailableSlots(
        appointmentDate,
        schedule,
        bookedAppointments,
        timeZone,
        now,
      )
      const selectedSlot = availableSlots.find((slot) => slot.startTime === requestedStart.toISOString())

      if (!selectedSlot) {
        return { error: 'That appointment slot is no longer available.' as const }
      }

      const selectedStart = new Date(selectedSlot.startTime)
      const selectedEnd = new Date(selectedSlot.endTime)
      const overlappingBooked = bookedAppointments.some(
        (existing) => existing.startTime < selectedEnd && existing.endTime > selectedStart,
      )
      if (overlappingBooked) {
        return { error: 'That appointment slot is no longer available.' as const }
      }

      effectiveStart = selectedStart
      slotEndTime = selectedEnd
    }

    // Never allocate a permanent OP token number to an unpaid PENDING reservation!
    // Tokens are assigned atomically ONLY once confirmed / paid / walk-in desk-approved.
    const allocatedTokenNumber = status === AppointmentStatus.CONFIRMED
      ? await allocateNextTokenNumber(transaction, { clinicId: effectiveClinicId, doctorId, appointmentDate: dateValue })
      : null

    const reservedUntil = status === AppointmentStatus.PENDING
      ? new Date(now.getTime() + policy.reservationHoldMinutes * 60_000)
      : null
    const confirmedAt = status === AppointmentStatus.CONFIRMED ? now : null

    const cleanGender = patientGender ? sanitizePlainText(patientGender, 30) : null
    const cleanMobile = patientMobile ? sanitizePlainText(patientMobile, 20) : null
    const cleanIssue = healthIssue ? sanitizePlainText(healthIssue, 1000) : null
    const cleanVitals = vitals ? sanitizePlainText(vitals, 1000) : null
    const feePaise = consultationFeePaise ?? getConsultationFeePaise(isEmergency)

    const appointment = await transaction.appointment.create({
      data: {
        clinicId: effectiveClinicId,
        patientId,
        ...(patientProfileId ? { patientProfileId } : {}),
        doctorId,
        specialtyId,
        appointmentDate: dateValue,
        startTime: effectiveStart,
        endTime: slotEndTime,
        status,
        source,
        ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
        isEmergency: false,
        isUnreservedWalkIn,
        tokenNumber: allocatedTokenNumber,
        reservedUntil,
        confirmedAt,
        dependantId,
        patientGender: cleanGender,
        patientAge,
        patientMobile: cleanMobile,
        healthIssue: cleanIssue,
        vitals: cleanVitals,
        consultationFeePaise: feePaise,
        ...(paymentStatus ? { paymentStatus } : {}),
      },
      select: appointmentSelect,
    })

    await recordAppointmentStateEvent(transaction, {
      clinicId: effectiveClinicId,
      appointmentId: appointment.id,
      actorUserId: actorUserId ?? patientId,
      actorRole: actorRole ?? 'PATIENT',
      eventType: status === AppointmentStatus.CONFIRMED ? 'BOOKING_CONFIRMED' : 'SLOT_HOLD_CREATED',
      fromStatus: null,
      toStatus: status,
      reason: source === BookingSource.WALKIN
        ? (isUnreservedWalkIn ? 'Dedicated walk-in desk queue registration' : 'Walk-in reserved slot booking')
        : `Booked via ${source}`,
      metadata: { source, tokenNumber: allocatedTokenNumber, isEmergency: false, isUnreservedWalkIn },
    })

    const notificationQueued = status === AppointmentStatus.CONFIRMED
      ? await enqueueBookingConfirmation(transaction, appointment)
      : false

    return { appointment, reused: false, notificationQueued }
  }, { maxWait: 10_000, timeout: 15_000 })
}
