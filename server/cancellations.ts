import { randomUUID } from 'node:crypto'
import {
  AppointmentStatus,
  BookingSource,
  DisruptionStatus,
  DoctorSessionStatus,
  NotificationType,
  PaymentStatus,
  Prisma,
  RefundStatus,
  UserRole,
  type PrismaClient,
} from './generated/prisma/client.js'
import { recordAppointmentStateEvent, recordAuditLog, resolveClinicPolicy } from './audit.js'
import { DEFAULT_CLINIC_ID } from './config.js'
import { createRazorpayRefund, getRazorpayConfig } from './payments.js'
import { enqueueNotification, recalculateQueue } from './queue.js'
import { sanitizePlainText } from './security.js'
import { appointmentDateValue, generateAvailableSlots } from './slots.js'
import { formatClinicTime, getClinicDateKey, getClinicWeekday } from './time.js'
import { allocateNextTokenNumber } from './token-allocator.js'

const disruptableStatuses: AppointmentStatus[] = [
  AppointmentStatus.PENDING,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_QUEUE,
  AppointmentStatus.SKIPPED,
]

export async function previewDoctorSessionCancellation(
  prisma: PrismaClient,
  {
    doctorId,
    sessionDate,
    callerClinicId,
    timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata',
  }: {
    doctorId: string
    sessionDate: string
    callerClinicId?: string
    timeZone?: string
  },
) {
  if (callerClinicId && typeof prisma.doctorProfile?.findUnique === 'function') {
    const doc = await prisma.doctorProfile.findUnique({
      where: { id: doctorId },
      select: { id: true, clinicId: true },
    }).catch(() => null) as { id: string; clinicId?: string } | null
    if (!doc || (doc.clinicId && doc.clinicId !== callerClinicId)) {
      return { error: 'Doctor profile does not belong to your clinic.' as const, statusCode: 403 as const }
    }
  }
  const dateValue = appointmentDateValue(sessionDate)
  const affected = await prisma.appointment.findMany({
    where: {
      doctorId,
      appointmentDate: dateValue,
      status: { in: disruptableStatuses },
    },
    select: {
      id: true,
      tokenNumber: true,
      startTime: true,
      status: true,
      paymentStatus: true,
      consultationFeePaise: true,
      patient: { select: { firstName: true, lastName: true } },
      dependant: { select: { fullName: true } },
    },
    orderBy: [{ startTime: 'asc' }, { tokenNumber: 'asc' }],
  })

  const paidCount = affected.filter(
    (entry) => entry.paymentStatus === PaymentStatus.CAPTURED || entry.paymentStatus === PaymentStatus.CASH_COLLECTED,
  ).length

  return {
    doctorId,
    sessionDate,
    affectedCount: affected.length,
    paidCount,
    affectedBookings: affected.map((entry) => ({
      id: entry.id,
      tokenNumber: entry.tokenNumber,
      patientName: entry.dependant?.fullName || `${entry.patient.firstName} ${entry.patient.lastName}`.trim(),
      slotTime: formatClinicTime(entry.startTime, timeZone),
      status: entry.status,
      paymentStatus: entry.paymentStatus,
      amountPaise: entry.consultationFeePaise,
    })),
  }
}

export async function cancelDoctorSessionByAdmin(
  prisma: PrismaClient,
  {
    doctorId,
    sessionDate,
    reason,
    actorUserId,
    actorRole,
    callerClinicId,
    timeZone: _timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata',
  }: {
    doctorId: string
    sessionDate: string
    reason: string
    actorUserId: string
    actorRole: UserRole
    callerClinicId?: string
    timeZone?: string
  },
) {
  if (actorRole !== UserRole.ADMIN) {
    return { error: 'Only clinic administrators can cancel a doctor session.' as const, statusCode: 403 as const }
  }

  const cleanReason = sanitizePlainText(reason, 480)
  if (cleanReason.length < 3) {
    return { error: 'Cancellation reason is required (at least 3 characters).' as const, statusCode: 400 as const }
  }

  const dateValue = appointmentDateValue(sessionDate)
  const now = new Date()

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM clinic_doctor_profiles
      WHERE id = ${doctorId}::uuid
      FOR UPDATE
    `)

    const doctor = await tx.doctorProfile.findUnique({
      where: { id: doctorId },
      include: {
        user: { select: { firstName: true, lastName: true } },
        specialty: { select: { name: true } },
      },
    })
    if (!doctor) {
      return { error: 'Doctor profile not found.' as const, statusCode: 404 as const }
    }

    const clinicId = (doctor as { clinicId?: string }).clinicId ?? DEFAULT_CLINIC_ID
    if (callerClinicId && (doctor as { clinicId?: string }).clinicId && clinicId !== callerClinicId) {
      return { error: 'Doctor profile does not belong to your clinic.' as const, statusCode: 403 as const }
    }

    if (typeof (tx as { doctorSession?: { upsert?: unknown } }).doctorSession?.upsert === 'function') {
      await tx.doctorSession.upsert({
        where: { doctorId_sessionDate: { doctorId, sessionDate: dateValue } },
        create: {
          clinicId,
          doctorId,
          sessionDate: dateValue,
          status: DoctorSessionStatus.CANCELLED,
          cancellationReason: cleanReason,
          cancelledByUserId: actorUserId,
          cancelledAt: now,
        },
        update: {
          status: DoctorSessionStatus.CANCELLED,
          cancellationReason: cleanReason,
          cancelledByUserId: actorUserId,
          cancelledAt: now,
        },
      })
    }

    const affected = await tx.appointment.findMany({
      where: {
        doctorId,
        appointmentDate: dateValue,
        status: { in: disruptableStatuses },
      },
      include: {
        patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
        doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
    })

    const publicBase = (process.env.APP_PUBLIC_URL?.trim() || 'https://clinic.srivoratech.in').replace(/\/$/, '')
    let notifiedCount = 0

    for (const appt of affected) {
      await tx.appointment.update({
        where: { id: appt.id },
        data: {
          disruptionStatus: DisruptionStatus.DOCTOR_CANCELLED,
          disruptionReason: cleanReason,
        },
      })

      await recordAppointmentStateEvent(tx, {
        clinicId,
        appointmentId: appt.id,
        actorUserId,
        actorRole,
        eventType: 'DOCTOR_SESSION_CANCELLED',
        fromStatus: appt.status,
        toStatus: appt.status,
        reason: cleanReason,
      })

      const queued = await enqueueNotification(
        tx,
        appt,
        NotificationType.DOCTOR_CANCELLED,
        undefined,
        { actionUrl: `${publicBase}/appointments`, note: cleanReason, dedupeSuffix: sessionDate },
      )
      if (queued) notifiedCount += 1
    }

    await recordAuditLog(tx, {
      clinicId,
      actorUserId,
      actorRole,
      action: 'DOCTOR_SESSION_CANCELLED',
      resourceType: 'DoctorSession',
      resourceId: `${doctorId}:${sessionDate}`,
      summary: `Cancelled Dr. ${doctor.user.firstName} ${doctor.user.lastName} on ${sessionDate} (${affected.length} bookings notified).`,
    })

    return {
      cancelled: true as const,
      doctorId,
      sessionDate,
      reason: cleanReason,
      affectedCount: affected.length,
      notifiedCount,
    }
  })
}

/**
 * Resolves a disrupted (doctor-cancelled) appointment via patient's explicit choice:
 * Move to next available valid slot reusing existing verified payment (no silent shift, no extra charge).
 */
export async function applyDisruptionReschedule(
  prisma: PrismaClient,
  {
    appointmentId,
    targetDoctorId,
    newDate,
    newStartTimeIso,
    actorUserId,
    actorRole,
    callerClinicId,
    timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata',
  }: {
    appointmentId: string
    targetDoctorId?: string
    newDate: string
    newStartTimeIso: string
    actorUserId: string
    actorRole: UserRole
    callerClinicId?: string
    timeZone?: string
  },
) {
  const requestedStart = new Date(newStartTimeIso)
  if (Number.isNaN(requestedStart.getTime()) || getClinicDateKey(requestedStart, timeZone) !== newDate) {
    return { error: 'newStartTime must fall on newDate in the clinic time zone.' as const, statusCode: 400 as const }
  }

  return prisma.$transaction(async (tx) => {
    const oldAppt = await tx.appointment.findUnique({ where: { id: appointmentId } })
    if (!oldAppt) {
      return { error: 'Appointment not found.' as const, statusCode: 404 as const }
    }
    const oldClinicId = (oldAppt as { clinicId?: string }).clinicId
    if (callerClinicId && oldClinicId && oldClinicId !== callerClinicId) {
      return { error: 'Appointment does not belong to your clinic.' as const, statusCode: 403 as const }
    }
    if (actorRole === UserRole.PATIENT && oldAppt.patientId !== actorUserId) {
      return { error: 'You cannot reschedule another patient appointment.' as const, statusCode: 403 as const }
    }
    if (oldAppt.status === AppointmentStatus.COMPLETED || oldAppt.status === AppointmentStatus.CANCELLED) {
      return { error: 'Completed or already-cancelled appointments cannot be moved.' as const, statusCode: 409 as const }
    }

    // Lock old doctor & target doctor in deterministic order to avoid deadlocks and race with refund
    const resolvedTargetDoctorId = targetDoctorId || oldAppt.doctorId
    const lockIds = Array.from(new Set([oldAppt.doctorId, resolvedTargetDoctorId])).sort()
    for (const lockId of lockIds) {
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM clinic_doctor_profiles
        WHERE id = ${lockId}::uuid
        FOR UPDATE
      `)
    }

    // Check if already refunded or has active refund request (prevents refund-and-reschedule race!)
    if (typeof (tx as { refundRequest?: { findFirst?: unknown } }).refundRequest?.findFirst === 'function') {
      const existingRefund = await tx.refundRequest.findFirst({
        where: {
          appointmentId: oldAppt.id,
          status: { in: [RefundStatus.REQUESTED, RefundStatus.APPROVED, RefundStatus.PROCESSING, RefundStatus.PROCESSED] },
        },
      })
      if (existingRefund) {
        return {
          error: 'A refund has already been requested or processed for this booking; cannot reuse payment to reschedule.' as const,
          statusCode: 409 as const,
        }
      }
    }

    if (
      oldAppt.paymentStatus === PaymentStatus.REFUNDED
      || oldAppt.paymentStatus === PaymentStatus.REFUND_PENDING
      || oldAppt.disruptionStatus === DisruptionStatus.PATIENT_RESCHEDULED
      || oldAppt.disruptionStatus === DisruptionStatus.REFUNDED
    ) {
      return {
        error: 'This disrupted booking was already resolved via refund or reschedule.' as const,
        statusCode: 409 as const,
      }
    }

    const weekday = getClinicWeekday(newDate)
    const targetDoctor = await tx.doctorProfile.findUnique({
      where: { id: resolvedTargetDoctorId },
      include: {
        user: { select: { isActive: true } },
        specialty: { select: { id: true, isActive: true } },
        schedules: { where: { dayOfWeek: weekday } },
      },
    })
    if (!targetDoctor || !targetDoctor.isAvailable || !targetDoctor.user.isActive || !targetDoctor.specialty.isActive) {
      return { error: 'Target doctor is unavailable.' as const, statusCode: 409 as const }
    }
    const targetDocClinic = (targetDoctor as { clinicId?: string }).clinicId
    if (oldClinicId && targetDocClinic && targetDocClinic !== oldClinicId) {
      return { error: 'Target doctor belongs to a different clinic.' as const, statusCode: 403 as const }
    }

    const schedule = targetDoctor.schedules[0]
    if (!schedule) {
      return { error: 'Doctor has no consultation schedule on the chosen date.' as const, statusCode: 409 as const }
    }

    const newDateValue = appointmentDateValue(newDate)
    const doctorSessionClient = (tx as {
      doctorSession?: { findUnique?: (args: unknown) => Promise<{ status: DoctorSessionStatus } | null> }
    }).doctorSession
    if (typeof doctorSessionClient?.findUnique === 'function') {
      const targetSession = await doctorSessionClient.findUnique({
        where: { doctorId_sessionDate: { doctorId: resolvedTargetDoctorId, sessionDate: newDateValue } },
      }).catch(() => null)
      if (targetSession?.status === DoctorSessionStatus.CANCELLED) {
        return { error: 'Target doctor session is cancelled on that date.' as const, statusCode: 409 as const }
      }
    }

    const booked = await tx.appointment.findMany({
      where: {
        doctorId: resolvedTargetDoctorId,
        appointmentDate: newDateValue,
        status: { not: AppointmentStatus.CANCELLED },
      },
      select: { startTime: true, endTime: true },
    })
    const available = generateAvailableSlots(newDate, schedule, booked, timeZone, new Date())
    const matchedSlot = available.find((slot) => slot.startTime === requestedStart.toISOString())
    if (!matchedSlot) {
      return { error: 'Selected replacement slot is no longer available.' as const, statusCode: 409 as const }
    }

    const isVerifiedPaid = oldAppt.paymentStatus === PaymentStatus.CAPTURED
      || oldAppt.paymentStatus === PaymentStatus.CASH_COLLECTED
      || oldAppt.paymentStatus === PaymentStatus.WAIVED
    const newStatus = isVerifiedPaid || oldAppt.status === AppointmentStatus.CONFIRMED
      ? AppointmentStatus.CONFIRMED
      : AppointmentStatus.PENDING

    const clinicId = (oldAppt as { clinicId?: string }).clinicId ?? DEFAULT_CLINIC_ID
    const newToken = newStatus === AppointmentStatus.CONFIRMED
      ? await allocateNextTokenNumber(tx, { clinicId, doctorId: resolvedTargetDoctorId, appointmentDate: newDateValue })
      : null

    const now = new Date()
    const createdReplacement = await tx.appointment.create({
      data: {
        clinicId,
        patientId: oldAppt.patientId,
        patientProfileId: oldAppt.patientProfileId ?? null,
        doctorId: resolvedTargetDoctorId,
        specialtyId: targetDoctor.specialtyId,
        appointmentDate: newDateValue,
        startTime: requestedStart,
        endTime: new Date(matchedSlot.endTime),
        status: newStatus,
        source: (oldAppt.source as BookingSource) ?? BookingSource.WEB,
        isEmergency: oldAppt.isEmergency,
        tokenNumber: newToken,
        confirmedAt: newStatus === AppointmentStatus.CONFIRMED ? now : null,
        dependantId: oldAppt.dependantId ?? null,
        patientGender: oldAppt.patientGender ?? null,
        patientAge: oldAppt.patientAge ?? null,
        patientMobile: oldAppt.patientMobile ?? null,
        healthIssue: oldAppt.healthIssue ?? null,
        vitals: oldAppt.vitals ?? null,
        consultationFeePaise: oldAppt.consultationFeePaise,
        paymentStatus: oldAppt.paymentStatus,
        rescheduledFromId: oldAppt.id,
      },
      include: {
        patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
        doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
    })

    // Transfer existing payment linkage or reference so same verified payment is reused once
    if (typeof tx.payment?.updateMany === 'function') {
      await tx.payment.updateMany({
        where: { appointmentId: oldAppt.id },
        data: { appointmentId: createdReplacement.id },
      })
    }

    await tx.appointment.update({
      where: { id: oldAppt.id },
      data: {
        status: AppointmentStatus.CANCELLED,
        disruptionStatus: DisruptionStatus.PATIENT_RESCHEDULED,
      },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId,
      appointmentId: oldAppt.id,
      actorUserId,
      actorRole,
      eventType: 'DISRUPTION_RESCHEDULED_OLD',
      fromStatus: oldAppt.status,
      toStatus: AppointmentStatus.CANCELLED,
      reason: `Moved to ${newDate}; old token #${oldAppt.tokenNumber ?? '?'} retired.`,
      metadata: { replacementAppointmentId: createdReplacement.id, newToken },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId,
      appointmentId: createdReplacement.id,
      actorUserId,
      actorRole,
      eventType: 'DISRUPTION_RESCHEDULED_NEW',
      fromStatus: null,
      toStatus: newStatus,
      reason: 'Created from doctor session cancellation with reused verified payment',
      metadata: { rescheduledFromId: oldAppt.id, newToken },
    })

    await recordAuditLog(tx, {
      clinicId,
      actorUserId,
      actorRole,
      action: 'DISRUPTION_RESCHEDULE',
      resourceType: 'Appointment',
      resourceId: createdReplacement.id,
      summary: `Rescheduled disrupted booking ${oldAppt.id.slice(0, 8)} -> ${newDate} token #${newToken ?? 'HOLD'}`,
    })

    if (newStatus === AppointmentStatus.CONFIRMED) {
      await enqueueNotification(tx, createdReplacement, NotificationType.BOOKING_CONFIRMATION)
    }

    await recalculateQueue(tx, resolvedTargetDoctorId, newDateValue, now).catch(() => undefined)
    return {
      rescheduled: true as const,
      oldAppointmentId: oldAppt.id,
      appointment: createdReplacement,
      paymentReused: isVerifiedPaid,
    }
  })
}

/**
 * Creates and/or processes an idempotent refund request returning funds to the original payment method.
 * Enforces no-refund-after-consultation and prevents refund-vs-reschedule race conditions.
 */
export async function requestOrProcessRefund(
  prisma: PrismaClient,
  {
    appointmentId,
    reason,
    actorUserId,
    actorRole,
    processImmediately = false,
  }: {
    appointmentId: string
    reason: string
    actorUserId: string
    actorRole: UserRole
    processImmediately?: boolean
  },
) {
  const cleanReason = sanitizePlainText(reason || 'Patient chose refund after doctor cancellation', 290)
  const txResult = await prisma.$transaction(async (tx) => {
    const appt = await tx.appointment.findUnique({ where: { id: appointmentId } })
    if (!appt) {
      return { error: 'Appointment not found.' as const, statusCode: 404 as const }
    }

    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM clinic_appointments
      WHERE id = ${appt.id}::uuid
      FOR UPDATE
    `).catch(() => undefined)

    if (actorRole === UserRole.PATIENT && appt.patientId !== actorUserId) {
      return { error: 'You cannot request a refund for another patient appointment.' as const, statusCode: 403 as const }
    }

    if (appt.status === AppointmentStatus.COMPLETED || appt.status === AppointmentStatus.IN_CONSULTATION) {
      return { error: 'Refund is unavailable because consultation was already started or delivered.' as const, statusCode: 409 as const }
    }

    if (appt.disruptionStatus === DisruptionStatus.PATIENT_RESCHEDULED) {
      return { error: 'This booking was already rescheduled using its payment and cannot also be refunded.' as const, statusCode: 409 as const }
    }

    const payment = await tx.payment.findFirst({
      where: {
        appointmentId: appt.id,
        status: { in: [PaymentStatus.CAPTURED, PaymentStatus.CASH_COLLECTED, PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED] },
      },
      orderBy: { createdAt: 'desc' },
    })

    if (!payment) {
      return { error: 'No captured or cash-collected payment was found to refund.' as const, statusCode: 404 as const }
    }

    const idempotencyKey = `refund_${payment.id}`
    const existingRefund = await tx.refundRequest.findUnique({
      where: { idempotencyKey },
    })

    if (existingRefund) {
      return {
        alreadyExists: true,
        refundRequest: existingRefund,
        payment,
        appointment: appt,
      }
    }

    const clinicId = (appt as { clinicId?: string }).clinicId ?? DEFAULT_CLINIC_ID
    const createdRefund = await tx.refundRequest.create({
      data: {
        clinicId,
        paymentId: payment.id,
        appointmentId: appt.id,
        patientId: appt.patientId,
        requestedByUserId: actorUserId,
        amountPaise: payment.amountPaise,
        reason: cleanReason,
        status: actorRole === UserRole.ADMIN && processImmediately ? RefundStatus.APPROVED : RefundStatus.REQUESTED,
        ...(actorRole === UserRole.ADMIN ? { approvedByUserId: actorUserId } : {}),
        idempotencyKey,
      },
    })

    await tx.payment.update({
      where: { id: payment.id },
      data: { status: PaymentStatus.REFUND_PENDING },
    })

    await tx.appointment.update({
      where: { id: appt.id },
      data: {
        status: AppointmentStatus.CANCELLED,
        paymentStatus: PaymentStatus.REFUND_PENDING,
        disruptionStatus: DisruptionStatus.REFUND_REQUESTED,
      },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId,
      appointmentId: appt.id,
      actorUserId,
      actorRole,
      eventType: 'REFUND_REQUESTED',
      fromStatus: appt.status,
      toStatus: AppointmentStatus.CANCELLED,
      reason: cleanReason,
      metadata: { refundRequestId: createdRefund.id, amountPaise: payment.amountPaise },
    })

    await recordAuditLog(tx, {
      clinicId,
      actorUserId,
      actorRole,
      action: 'REFUND_REQUESTED',
      resourceType: 'RefundRequest',
      resourceId: createdRefund.id,
      summary: `Refund requested (${payment.amountPaise} paise) for booking ${appt.id.slice(0, 8)}`,
    })

    return {
      alreadyExists: false,
      refundRequest: createdRefund,
      payment,
      appointment: appt,
    }
  })

  if ('error' in txResult) {
    return txResult
  }

  if (!processImmediately || actorRole !== UserRole.ADMIN) {
    return txResult
  }

  return executeApprovedRefund(prisma, {
    refundRequestId: txResult.refundRequest.id,
    actorUserId,
    actorRole,
  })
}

export async function executeApprovedRefund(
  prisma: PrismaClient,
  {
    refundRequestId,
    actorUserId,
    actorRole,
  }: {
    refundRequestId: string
    actorUserId: string
    actorRole: UserRole
  },
) {
  if (actorRole !== UserRole.ADMIN) {
    return { error: 'Only clinic administrators can approve and execute refunds.' as const, statusCode: 403 as const }
  }

  const refundRow = await prisma.refundRequest.findUnique({
    where: { id: refundRequestId },
    include: {
      payment: true,
      appointment: {
        include: {
          patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
          doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { name: true } },
        },
      },
    },
  })

  if (!refundRow) {
    return { error: 'Refund request not found.' as const, statusCode: 404 as const }
  }

  if (refundRow.status === RefundStatus.PROCESSED) {
    return { alreadyProcessed: true, refundRequest: refundRow, payment: refundRow.payment, appointment: refundRow.appointment }
  }

  if (refundRow.appointment.disruptionStatus === DisruptionStatus.PATIENT_RESCHEDULED) {
    return { error: 'Cannot process refund: appointment was already rescheduled.' as const, statusCode: 409 as const }
  }

  const now = new Date()
  const isCash = refundRow.payment.provider === 'CASH' || refundRow.payment.paymentMethod === 'CASH'
  const policy = await resolveClinicPolicy(prisma, refundRow.clinicId)

  if (isCash) {
    const finalized = await prisma.$transaction(async (tx) => {
      const updatedRefund = await tx.refundRequest.update({
        where: { id: refundRow.id },
        data: {
          status: RefundStatus.PROCESSED,
          approvedByUserId: actorUserId,
          providerRefundId: `cash_rfnd_${randomUUID().slice(0, 10)}`,
          processedAt: now,
        },
      })
      const updatedPayment = await tx.payment.update({
        where: { id: refundRow.paymentId },
        data: {
          status: PaymentStatus.REFUNDED,
          reversedAt: now,
          reversedByUserId: actorUserId,
          reversalReason: refundRow.reason,
        },
      })
      await tx.appointment.update({
        where: { id: refundRow.appointmentId },
        data: {
          paymentStatus: PaymentStatus.REFUNDED,
          disruptionStatus: DisruptionStatus.REFUNDED,
        },
      })
      await enqueueNotification(
        tx,
        refundRow.appointment,
        NotificationType.REFUND_UPDATE,
        undefined,
        { note: `Cash refund of INR ${(refundRow.amountPaise / 100).toFixed(2)} recorded at clinic desk.`, dedupeSuffix: refundRow.id },
      )
      await recordAuditLog(tx, {
        clinicId: policy.id,
        actorUserId,
        actorRole,
        action: 'CASH_REFUND_PROCESSED',
        resourceType: 'RefundRequest',
        resourceId: refundRow.id,
        summary: `Cash refund processed (${refundRow.amountPaise} paise)`,
      })
      return { refundRequest: updatedRefund, payment: updatedPayment }
    })

    return { alreadyProcessed: false, ...finalized, appointment: refundRow.appointment }
  }

  const providerPaymentId = refundRow.payment.providerPaymentId
  const config = getRazorpayConfig()
  if (!providerPaymentId || !config.configured) {
    return {
      error: 'Razorpay payment ID or gateway credentials missing; refund stays APPROVED/pending manual desk verification.' as const,
      statusCode: 503 as const,
    }
  }

  await prisma.refundRequest.update({
    where: { id: refundRow.id },
    data: { status: RefundStatus.PROCESSING, approvedByUserId: actorUserId },
  })

  const rzpRefund = await createRazorpayRefund({
    providerPaymentId,
    amountPaise: refundRow.amountPaise,
    receipt: `rfnd_${refundRow.id.replace(/-/g, '').slice(0, 24)}`,
    notes: {
      appointmentId: refundRow.appointmentId,
      refundRequestId: refundRow.id,
    },
  })

  if ('error' in rzpRefund) {
    const errMessage = rzpRefund.error ?? 'Razorpay refund API failed.'
    const failedRefund = await prisma.refundRequest.update({
      where: { id: refundRow.id },
      data: {
        status: RefundStatus.FAILED,
        failureReason: sanitizePlainText(errMessage, 290),
      },
    })
    return {
      error: errMessage,
      statusCode: rzpRefund.statusCode,
      refundRequest: failedRefund,
    }
  }

  const processedStatus = rzpRefund.refund.status === 'processed'
    ? RefundStatus.PROCESSED
    : RefundStatus.PROCESSING

  const finalized = await prisma.$transaction(async (tx) => {
    const updatedRefund = await tx.refundRequest.update({
      where: { id: refundRow.id },
      data: {
        status: processedStatus,
        providerRefundId: rzpRefund.refund.id,
        failureReason: null,
        ...(processedStatus === RefundStatus.PROCESSED ? { processedAt: now } : {}),
      },
    })
    const updatedPayment = await tx.payment.update({
      where: { id: refundRow.paymentId },
      data: {
        status: processedStatus === RefundStatus.PROCESSED ? PaymentStatus.REFUNDED : PaymentStatus.REFUND_PENDING,
      },
    })
    await tx.appointment.update({
      where: { id: refundRow.appointmentId },
      data: {
        paymentStatus: processedStatus === RefundStatus.PROCESSED ? PaymentStatus.REFUNDED : PaymentStatus.REFUND_PENDING,
        disruptionStatus: processedStatus === RefundStatus.PROCESSED ? DisruptionStatus.REFUNDED : DisruptionStatus.REFUND_REQUESTED,
      },
    })
    await enqueueNotification(
      tx,
      refundRow.appointment,
      NotificationType.REFUND_UPDATE,
      undefined,
      {
        note: `Refund initiated to original payment method (${rzpRefund.refund.id}). Bank credit timeline depends on UPI/bank processing (typically 5–7 business days).`,
        dedupeSuffix: refundRow.id,
      },
    )
    await recordAuditLog(tx, {
      clinicId: policy.id,
      actorUserId,
      actorRole,
      action: 'RAZORPAY_REFUND_INITIATED',
      resourceType: 'RefundRequest',
      resourceId: refundRow.id,
      summary: `Initiated Razorpay refund ${rzpRefund.refund.id} (${refundRow.amountPaise} paise, status=${processedStatus})`,
    })
    return { refundRequest: updatedRefund, payment: updatedPayment }
  })

  return { alreadyProcessed: false, ...finalized, appointment: refundRow.appointment }
}
