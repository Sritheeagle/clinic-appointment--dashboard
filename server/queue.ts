import {
  AppointmentStatus,
  DoctorSessionStatus,
  NotificationType,
  Prisma,
  type PrismaClient,
} from './generated/prisma/client.js'
import { recordAppointmentStateEvent, recordAuditLog, resolveClinicPolicy } from './audit.js'
import { DEFAULT_CLINIC_ID } from './config.js'
import { getMetaConfiguration, recordSimulatedWhatsAppMessage, formatWhatsAppNotificationFallbackText, type WhatsAppPayload } from './notifications/meta-whatsapp.js'
import { formatClinicTime, formatDatabaseTime, getClinicDateKey, getClinicWeekday, localTimeToUtc } from './time.js'

type Transaction = Prisma.TransactionClient

const waitingQueueStatuses: AppointmentStatus[] = [AppointmentStatus.IN_QUEUE]
const projectedActiveStatuses: AppointmentStatus[] = [AppointmentStatus.IN_QUEUE, AppointmentStatus.CONFIRMED]

function notificationPayload(appointment: {
  id: string
  appointmentDate: Date
  startTime: Date
  tokenNumber: number | null
  patient: { firstName: string; phone: string | null; whatsappConsent: boolean }
  doctor: { user: { firstName: string; lastName: string } }
  specialty: { name: string }
}, estimatedWaitMinutes?: number): WhatsAppPayload | null {
  const simulated = process.env.WHATSAPP_SIMULATED_MODE === 'true'
  if (!appointment.patient.whatsappConsent || !appointment.patient.phone || (!getMetaConfiguration() && !simulated)) {
    return null
  }

  const timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'

  return {
    to: appointment.patient.phone,
    firstName: appointment.patient.firstName,
    doctorName: `Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`,
    specialty: appointment.specialty.name,
    appointmentDate: appointment.appointmentDate.toISOString().slice(0, 10),
    appointmentTime: formatClinicTime(appointment.startTime, timeZone),
    tokenNumber: appointment.tokenNumber ?? 0,
    estimatedWaitMinutes,
  }
}

export async function enqueueNotification(
  transaction: Transaction,
  appointment: Parameters<typeof notificationPayload>[0],
  type: NotificationType,
  estimatedWaitMinutes?: number,
  extra?: { actionUrl?: string; note?: string; dedupeSuffix?: string },
) {
  const payload = notificationPayload(appointment, estimatedWaitMinutes)

  if (!payload) {
    return false
  }

  if (extra?.actionUrl) payload.actionUrl = extra.actionUrl
  if (extra?.note) payload.note = extra.note

  const simulated = process.env.WHATSAPP_SIMULATED_MODE === 'true' && !getMetaConfiguration()
  if (simulated) {
    recordSimulatedWhatsAppMessage({
      to: payload.to,
      type,
      body: formatWhatsAppNotificationFallbackText(type, payload),
    })
  }

  const dedupeKey = extra?.dedupeSuffix
    ? `${type}:${appointment.id}:${extra.dedupeSuffix}`
    : `${type}:${appointment.id}`

  if (typeof (transaction as { notificationOutbox?: { createMany?: (args: unknown) => Promise<unknown> } }).notificationOutbox?.createMany === 'function') {
    await transaction.notificationOutbox.createMany({
      data: [{
        appointmentId: appointment.id,
        type,
        dedupeKey,
        ...(simulated ? { channelMode: 'SIMULATED' } : {}),
        payload: payload as Prisma.InputJsonValue,
      }],
      skipDuplicates: true,
    })
  }

  return true
}

export async function enqueueBookingConfirmation(
  transaction: Transaction,
  appointment: Parameters<typeof notificationPayload>[0],
) {
  return enqueueNotification(transaction, appointment, NotificationType.BOOKING_CONFIRMATION)
}

export type DoctorSessionSnapshot = {
  doctorId: string
  sessionDate: string
  status: DoctorSessionStatus
  scheduledStartAt: string | null
  actualStartAt: string | null
  pausedAt: string | null
  delayMinutes: number
  etaReliable: boolean
  sessionNote: string | null
  cancellationReason: string | null
}

function sortQueueCandidates<T extends {
  status: AppointmentStatus
  isEmergency?: boolean
  queuePosition?: number | null
  startTime: Date
  tokenNumber?: number | null
  createdAt?: Date
}>(rows: T[]) {
  return [...rows].sort((a, b) => {
    const emergencyDiff = Number(Boolean(b.isEmergency)) - Number(Boolean(a.isEmergency))
    if (emergencyDiff !== 0) return emergencyDiff

    const statusOrder = (s: AppointmentStatus) => (s === AppointmentStatus.IN_QUEUE ? 0 : s === AppointmentStatus.CONFIRMED ? 1 : 2)
    const statusDiff = statusOrder(a.status) - statusOrder(b.status)
    if (statusDiff !== 0) return statusDiff

    const aPos = a.queuePosition ?? Number.MAX_SAFE_INTEGER
    const bPos = b.queuePosition ?? Number.MAX_SAFE_INTEGER
    if (aPos !== bPos) return aPos - bPos

    const timeDiff = new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
    if (timeDiff !== 0) return timeDiff

    const aTok = a.tokenNumber ?? Number.MAX_SAFE_INTEGER
    const bTok = b.tokenNumber ?? Number.MAX_SAFE_INTEGER
    if (aTok !== bTok) return aTok - bTok

    return (a.createdAt ? new Date(a.createdAt).getTime() : 0) - (b.createdAt ? new Date(b.createdAt).getTime() : 0)
  })
}

export async function getDoctorSessionSnapshot(
  db: Transaction | PrismaClient,
  doctorId: string,
  queueDate: Date,
  now = new Date(),
  timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata',
): Promise<DoctorSessionSnapshot> {
  const dateKey = queueDate.toISOString().slice(0, 10)
  const weekday = getClinicWeekday(dateKey)
  const alignedNowMs = Math.floor(now.getTime() / 60_000) * 60_000

  const scheduleClient = (db as {
    doctorSchedule?: { findUnique?: (args: unknown) => Promise<{ startTime: Date } | null> }
  }).doctorSchedule
  const sessionClient = (db as {
    doctorSession?: {
      findUnique?: (args: unknown) => Promise<{
        status: DoctorSessionStatus
        scheduledStartAt?: Date | null
        actualStartAt?: Date | null
        pausedAt?: Date | null
        totalPausedMinutes?: number
        sessionNote?: string | null
        cancellationReason?: string | null
      } | null>
    }
  }).doctorSession
  const queueDayClient = (db as {
    doctorQueueDay?: { findUnique?: (args: unknown) => Promise<{ delayBufferMinutes: number } | null> }
  }).doctorQueueDay

  const schedule = typeof scheduleClient?.findUnique === 'function'
    ? await scheduleClient.findUnique({ where: { doctorId_dayOfWeek: { doctorId, dayOfWeek: weekday } } }).catch(() => null)
    : null
  const session = typeof sessionClient?.findUnique === 'function'
    ? await sessionClient.findUnique({ where: { doctorId_sessionDate: { doctorId, sessionDate: queueDate } } }).catch(() => null)
    : null
  const queueDay = typeof queueDayClient?.findUnique === 'function'
    ? await queueDayClient.findUnique({ where: { doctorId_queueDate: { doctorId, queueDate } }, select: { delayBufferMinutes: true } }).catch(() => null)
    : null

  let scheduledStartAt: Date | null = session?.scheduledStartAt ?? null
  if (!scheduledStartAt && schedule?.startTime) {
    try {
      scheduledStartAt = localTimeToUtc(dateKey, formatDatabaseTime(schedule.startTime), timeZone)
    } catch {
      scheduledStartAt = null
    }
  }

  const status = session?.status ?? DoctorSessionStatus.NOT_STARTED
  const actualStartAt = session?.actualStartAt ?? null
  const totalPaused = session?.totalPausedMinutes ?? 0
  const bufferMinutes = queueDay?.delayBufferMinutes ?? 0

  let lateStartMinutes = 0
  if (actualStartAt && scheduledStartAt) {
    lateStartMinutes = Math.max(0, Math.ceil((actualStartAt.getTime() - scheduledStartAt.getTime()) / 60_000))
  } else if (
    (status === DoctorSessionStatus.NOT_STARTED || status === DoctorSessionStatus.OFFLINE)
    && scheduledStartAt
    && alignedNowMs > scheduledStartAt.getTime()
  ) {
    lateStartMinutes = Math.max(0, Math.ceil((alignedNowMs - scheduledStartAt.getTime()) / 60_000))
  }

  const activePauseMinutes = status === DoctorSessionStatus.PAUSED && session?.pausedAt
    ? Math.max(1, Math.ceil((alignedNowMs - session.pausedAt.getTime()) / 60_000))
    : 0

  const delayMinutes = Math.max(bufferMinutes, lateStartMinutes + totalPaused + activePauseMinutes)
  const etaReliable = status !== DoctorSessionStatus.OFFLINE
    && status !== DoctorSessionStatus.CANCELLED
    && status !== DoctorSessionStatus.PAUSED

  return {
    doctorId,
    sessionDate: dateKey,
    status,
    scheduledStartAt: scheduledStartAt ? scheduledStartAt.toISOString() : null,
    actualStartAt: actualStartAt ? actualStartAt.toISOString() : null,
    pausedAt: session?.pausedAt ? session.pausedAt.toISOString() : null,
    delayMinutes,
    etaReliable,
    sessionNote: session?.sessionNote ?? null,
    cancellationReason: session?.cancellationReason ?? null,
  }
}

export type ComputedQueueProjection = {
  doctorSession: DoctorSessionSnapshot
  entriesById: Map<string, {
    appointmentId: string
    queuePosition: number | null
    waitMinutes: number | null
    etaRangeMin: number | null
    etaRangeMax: number | null
    estimatedStartTime: Date | null
    etaUpdatedAt: Date
  }>
}

/**
 * Computes ONE authoritative server-derived wait/ETA/position projection shared across Patient, Reception, Doctor, and Admin.
 */
export async function computeDoctorQueueProjection(
  db: Transaction | PrismaClient,
  doctorId: string,
  queueDate: Date,
  now = new Date(),
  timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata',
): Promise<ComputedQueueProjection> {
  const doctor = await db.doctorProfile.findUnique({
    where: { id: doctorId },
    select: { averageConsultationMinutes: true, isAvailable: true },
  })
  if (!doctor) {
    throw new Error('Doctor profile was not found while projecting queue.')
  }

  const alignedNowMs = Math.floor(now.getTime() / 60_000) * 60_000
  const alignedNow = new Date(alignedNowMs)
  const avgMin = Math.max(5, doctor.averageConsultationMinutes || 15)
  const doctorSession = await getDoctorSessionSnapshot(db, doctorId, queueDate, alignedNow, timeZone)

  const rows = await db.appointment.findMany({
    where: {
      doctorId,
      appointmentDate: queueDate,
      status: { in: [AppointmentStatus.IN_CONSULTATION, AppointmentStatus.IN_QUEUE, AppointmentStatus.CONFIRMED] },
    },
    select: {
      id: true,
      status: true,
      isEmergency: true,
      queuePosition: true,
      startTime: true,
      tokenNumber: true,
      consultationStartedAt: true,
      createdAt: true,
    },
    orderBy: [{ isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }, { createdAt: 'asc' }],
  })

  const activeConsult = rows.find((r) => r.status === AppointmentStatus.IN_CONSULTATION)
  let activeRemainingMinutes = 0
  if (activeConsult) {
    const startedMs = activeConsult.consultationStartedAt?.getTime() ?? activeConsult.startTime.getTime()
    activeRemainingMinutes = Math.max(2, Math.ceil((startedMs + avgMin * 60_000 - alignedNowMs) / 60_000))
  }

  const orderedWaiting = sortQueueCandidates(
    rows.filter((r) => projectedActiveStatuses.includes(r.status)),
  )

  const entriesById = new Map<string, {
    appointmentId: string
    queuePosition: number | null
    waitMinutes: number | null
    etaRangeMin: number | null
    etaRangeMax: number | null
    estimatedStartTime: Date | null
    etaUpdatedAt: Date
  }>()

  if (activeConsult) {
    entriesById.set(activeConsult.id, {
      appointmentId: activeConsult.id,
      queuePosition: 0,
      waitMinutes: 0,
      etaRangeMin: 0,
      etaRangeMax: 0,
      estimatedStartTime: alignedNow,
      etaUpdatedAt: alignedNow,
    })
  }

  const clinicTodayKey = getClinicDateKey(alignedNow, timeZone)
  const isFutureSessionDate = doctorSession.sessionDate > clinicTodayKey
  const baseClockMs = alignedNowMs
  const sessionStartDelayMs = doctorSession.status === DoctorSessionStatus.NOT_STARTED && doctorSession.scheduledStartAt
    ? Math.max(0, new Date(doctorSession.scheduledStartAt).getTime() - baseClockMs)
    : 0

  for (const [index, appointment] of orderedWaiting.entries()) {
    const queuePos = index + 1
    const positionWaitMin = activeRemainingMinutes + index * avgMin
    const scheduledWaitMin = Math.max(0, Math.ceil((new Date(appointment.startTime).getTime() - baseClockMs) / 60_000))

    let waitMinutes: number
    if (isFutureSessionDate && doctorSession.status !== DoctorSessionStatus.ONLINE) {
      // Preserve accurate future-session start anchoring so tomorrow's queue never jumps to today before session start
      const futureAnchorMin = Math.ceil(sessionStartDelayMs / 60_000) + doctorSession.delayMinutes + positionWaitMin
      waitMinutes = Math.max(scheduledWaitMin + doctorSession.delayMinutes, futureAnchorMin)
    } else if (appointment.status === AppointmentStatus.IN_QUEUE) {
      // Checked-in same-day patient: live queue position drives ETA once doctor is ONLINE or consulting today
      const doctorActivelyConsulting = doctorSession.status === DoctorSessionStatus.ONLINE || (!isFutureSessionDate && Boolean(activeConsult))
      waitMinutes = doctorActivelyConsulting
        ? Math.max(0, positionWaitMin)
        : Math.max(positionWaitMin + doctorSession.delayMinutes, Math.ceil(sessionStartDelayMs / 60_000) + doctorSession.delayMinutes + positionWaitMin)
    } else {
      // Confirmed (not yet checked in): max of scheduled offset (+ delay) and queue position estimate
      waitMinutes = Math.max(scheduledWaitMin + doctorSession.delayMinutes, positionWaitMin + doctorSession.delayMinutes)
    }

    const estimatedStartTime = new Date(baseClockMs + waitMinutes * 60_000)
    const etaRangeMin = Math.max(0, waitMinutes - 3)
    const etaRangeMax = waitMinutes + Math.max(5, Math.round(avgMin * 0.5))

    entriesById.set(appointment.id, {
      appointmentId: appointment.id,
      queuePosition: queuePos,
      waitMinutes,
      etaRangeMin,
      etaRangeMax,
      estimatedStartTime,
      etaUpdatedAt: alignedNow,
    })
  }

  return { doctorSession, entriesById }
}

export async function recalculateQueue(
  transaction: Transaction,
  doctorId: string,
  queueDate: Date,
  now = new Date(),
) {
  const doctor = await transaction.doctorProfile.findUnique({
    where: { id: doctorId },
    select: { averageConsultationMinutes: true },
  })

  if (!doctor) {
    throw new Error('Doctor profile was not found while recalculating the queue.')
  }

  const timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'
  const projection = await computeDoctorQueueProjection(transaction, doctorId, queueDate, now, timeZone)
  const waiting = await transaction.appointment.findMany({
    where: {
      doctorId,
      appointmentDate: queueDate,
      status: { in: projectedActiveStatuses },
    },
    include: {
      patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { name: true } },
    },
    orderBy: [{ isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }, { createdAt: 'asc' }],
  })

  let inQueueCount = 0
  for (const appointment of waiting) {
    if (waitingQueueStatuses.includes(appointment.status)) {
      inQueueCount += 1
    }
    const projected = projection.entriesById.get(appointment.id)
    if (!projected) continue

    const estimatedStartTime = projected.estimatedStartTime
    const waitMinutes = projected.waitMinutes ?? 0

    await transaction.appointment.update({
      where: { id: appointment.id },
      data: {
        estimatedStartTime,
        queuePosition: projected.queuePosition,
        etaRangeMin: projected.etaRangeMin,
        etaRangeMax: projected.etaRangeMax,
        etaUpdatedAt: now,
      },
    })

    if (estimatedStartTime) {
      const delayedByMinutes = Math.ceil((estimatedStartTime.getTime() - appointment.startTime.getTime()) / 60_000)

      if (delayedByMinutes > 15 && !appointment.delayNotifiedAt) {
        const publicBase = (process.env.APP_PUBLIC_URL?.trim() || 'https://clinic.srivoratech.in').replace(/\/$/, '')
        const enqueued = await enqueueNotification(
          transaction,
          appointment,
          NotificationType.DELAY_ALERT,
          waitMinutes,
          { actionUrl: `${publicBase}/appointments` },
        )

        if (enqueued) {
          await transaction.appointment.update({
            where: { id: appointment.id },
            data: { delayNotifiedAt: now },
          })
        }
      }
    }
  }

  return inQueueCount
}

export async function updateQueueAfterStatusChange(
  transaction: Transaction,
  doctorId: string,
  queueDate: Date,
  previousStatus: AppointmentStatus,
  status: AppointmentStatus,
  changedAppointment: {
    id?: string
    endTime: Date
    tokenNumber: number | null
  },
  now = new Date(),
) {
  if (previousStatus === AppointmentStatus.PENDING && status === AppointmentStatus.CONFIRMED && changedAppointment.id) {
    const confirmedAppointment = await transaction.appointment.findUnique({
      where: { id: changedAppointment.id },
      select: {
        id: true,
        appointmentDate: true,
        startTime: true,
        tokenNumber: true,
        patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
        doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
    })

    if (confirmedAppointment) {
      await enqueueBookingConfirmation(transaction, confirmedAppointment)
    }
    if (typeof (transaction as { doctorProfile?: { findUnique?: unknown } }).doctorProfile?.findUnique === 'function') {
      await recalculateQueue(transaction, doctorId, queueDate, now).catch(() => undefined)
    }
    return
  }

  if (
    status === AppointmentStatus.IN_QUEUE
    || status === AppointmentStatus.IN_CONSULTATION
    || status === AppointmentStatus.SKIPPED
    || status === AppointmentStatus.CANCELLED
  ) {
    await recalculateQueue(transaction, doctorId, queueDate, now)
    return
  }

  if (status === AppointmentStatus.NO_SHOW && previousStatus === AppointmentStatus.IN_QUEUE) {
    await recalculateQueue(transaction, doctorId, queueDate, now)
    return
  }

  if (status !== AppointmentStatus.COMPLETED) {
    return
  }

  const delayMinutes = Math.max(
    0,
    Math.ceil((now.getTime() - changedAppointment.endTime.getTime()) / 60_000),
  )

  if (delayMinutes > 0) {
    await transaction.doctorQueueDay.upsert({
      where: { doctorId_queueDate: { doctorId, queueDate } },
      create: { doctorId, queueDate, delayBufferMinutes: delayMinutes },
      update: { delayBufferMinutes: { increment: delayMinutes } },
    })
  }

  const nextPatient = await transaction.appointment.findFirst({
    where: {
      doctorId,
      appointmentDate: queueDate,
      status: AppointmentStatus.IN_QUEUE,
    },
    include: {
      patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { name: true } },
    },
    orderBy: [{ isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
  })

  if (nextPatient) {
    await enqueueNotification(transaction, nextPatient, NotificationType.QUEUE_READY)
  }

  await recalculateQueue(transaction, doctorId, queueDate, now)
}

/**
 * Transitions a late/absent checked-in or confirmed patient to SKIPPED with clinic grace window.
 */
export async function skipQueueAppointment(
  prisma: PrismaClient,
  {
    appointmentId,
    actorUserId,
    actorRole,
    reason,
    callerClinicId,
    now = new Date(),
  }: {
    appointmentId: string
    actorUserId: string
    actorRole: string
    reason?: string
    callerClinicId?: string
    now?: Date
  },
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.appointment.findUnique({ where: { id: appointmentId } })
    if (!existing) {
      return { error: 'Appointment not found.' as const, statusCode: 404 as const }
    }
    const existingClinicId = (existing as { clinicId?: string }).clinicId
    if (callerClinicId && existingClinicId && existingClinicId !== callerClinicId) {
      return { error: 'Appointment does not belong to your clinic.' as const, statusCode: 403 as const }
    }

    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM clinic_doctor_profiles
      WHERE id = ${existing.doctorId}::uuid
      FOR UPDATE
    `)

    if (
      existing.status !== AppointmentStatus.CONFIRMED
      && existing.status !== AppointmentStatus.IN_QUEUE
    ) {
      return { error: 'Only confirmed or checked-in waiting patients can be skipped.' as const, statusCode: 409 as const }
    }

    const clinicId = (existing as { clinicId?: string }).clinicId || DEFAULT_CLINIC_ID
    const policy = await resolveClinicPolicy(tx as unknown as PrismaClient, clinicId)
    const graceExpiresAt = new Date(now.getTime() + policy.gracePeriodMinutes * 60_000)

    const updated = await tx.appointment.update({
      where: { id: existing.id },
      data: {
        status: AppointmentStatus.SKIPPED,
        queuePosition: null,
        graceExpiresAt,
      },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId,
      appointmentId: existing.id,
      actorUserId,
      actorRole,
      eventType: 'SKIPPED_WITH_GRACE',
      fromStatus: existing.status,
      toStatus: AppointmentStatus.SKIPPED,
      fromQueuePos: existing.queuePosition ?? null,
      toQueuePos: null,
      reason: reason || `Skipped at check-in; ${policy.gracePeriodMinutes}-minute grace window active.`,
    })

    await recalculateQueue(tx, existing.doctorId, existing.appointmentDate, now)
    return { appointment: updated, graceExpiresAt, gracePeriodMinutes: policy.gracePeriodMinutes }
  })
}

/**
 * Requeues a skipped or no-show patient fairly using clinic grace rules.
 * Never interrupts an active IN_CONSULTATION visit and prevents repeated queue starvation.
 */
export async function requeueAppointment(
  prisma: PrismaClient,
  {
    appointmentId,
    actorUserId,
    actorRole,
    reason,
    priorityOverride = false,
    callerClinicId,
    now = new Date(),
  }: {
    appointmentId: string
    actorUserId: string
    actorRole: string
    reason?: string
    priorityOverride?: boolean
    callerClinicId?: string
    now?: Date
  },
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.appointment.findUnique({ where: { id: appointmentId } })
    if (!existing) {
      return { error: 'Appointment not found.' as const, statusCode: 404 as const }
    }
    const existingClinicId = (existing as { clinicId?: string }).clinicId
    if (callerClinicId && existingClinicId && existingClinicId !== callerClinicId) {
      return { error: 'Appointment does not belong to your clinic.' as const, statusCode: 403 as const }
    }

    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM clinic_doctor_profiles
      WHERE id = ${existing.doctorId}::uuid
      FOR UPDATE
    `)

    if (existing.status !== AppointmentStatus.SKIPPED && existing.status !== AppointmentStatus.NO_SHOW) {
      return { error: 'Only skipped or no-show appointments can be requeued.' as const, statusCode: 409 as const }
    }

    const clinicId = (existing as { clinicId?: string }).clinicId || DEFAULT_CLINIC_ID
    const policy = await resolveClinicPolicy(tx as unknown as PrismaClient, clinicId)
    const currentRequeues = existing.requeueCount ?? 0

    if (currentRequeues >= policy.maxRequeueCount && !priorityOverride) {
      return {
        error: `Maximum ${policy.maxRequeueCount} requeues reached. Staff/Doctor priority override with reason or reschedule is required.` as const,
        statusCode: 409 as const,
      }
    }

    if (priorityOverride && (!reason || reason.trim().length < 3)) {
      return { error: 'Priority override requires an explicit operational reason.' as const, statusCode: 400 as const }
    }

    const sessionSnap = await getDoctorSessionSnapshot(tx, existing.doctorId, existing.appointmentDate, now)
    const doctorWasDelayed = sessionSnap.delayMinutes > policy.gracePeriodMinutes
    const withinGrace = Boolean(
      priorityOverride
      || doctorWasDelayed
      || (existing.graceExpiresAt && now.getTime() <= existing.graceExpiresAt.getTime()),
    )

    const currentWaiting = await tx.appointment.findMany({
      where: {
        doctorId: existing.doctorId,
        appointmentDate: existing.appointmentDate,
        status: AppointmentStatus.IN_QUEUE,
      },
      select: { id: true, queuePosition: true },
    })

    let targetPosition: number
    if (withinGrace) {
      // Shift existing waiting queuePositions down by 1 so late-within-grace gets next eligible spot without interrupting active visit
      targetPosition = 1
      for (const waitingRow of currentWaiting) {
        await tx.appointment.update({
          where: { id: waitingRow.id },
          data: { queuePosition: (waitingRow.queuePosition ?? 1) + 1 },
        })
      }
    } else {
      const maxPos = currentWaiting.reduce((max, row) => Math.max(max, row.queuePosition ?? 0), currentWaiting.length)
      targetPosition = maxPos + 1
    }

    const updated = await tx.appointment.update({
      where: { id: existing.id },
      data: {
        status: AppointmentStatus.IN_QUEUE,
        queuePosition: targetPosition,
        requeueCount: currentRequeues + 1,
        checkedInAt: existing.checkedInAt ?? now,
        graceExpiresAt: null,
      },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId,
      appointmentId: existing.id,
      actorUserId,
      actorRole,
      eventType: withinGrace ? 'REQUEUED_WITHIN_GRACE' : 'REQUEUED_FAIR_BACK',
      fromStatus: existing.status,
      toStatus: AppointmentStatus.IN_QUEUE,
      fromQueuePos: existing.queuePosition ?? null,
      toQueuePos: targetPosition,
      reason: reason || (withinGrace ? 'Returned within clinic grace period' : 'Returned beyond grace period; queued behind eligible waiting patients'),
      metadata: { withinGrace, doctorWasDelayed, priorityOverride, requeueCount: currentRequeues + 1 },
    })

    await recordAuditLog(tx, {
      clinicId,
      actorUserId,
      actorRole,
      action: priorityOverride ? 'QUEUE_PRIORITY_OVERRIDE' : 'QUEUE_REQUEUE',
      resourceType: 'Appointment',
      resourceId: existing.id,
      summary: `Requeued token #${existing.tokenNumber ?? '?'} (withinGrace=${withinGrace})`,
    })

    await recalculateQueue(tx, existing.doctorId, existing.appointmentDate, now)
    return { appointment: updated, withinGrace, queuePosition: targetPosition }
  })
}
