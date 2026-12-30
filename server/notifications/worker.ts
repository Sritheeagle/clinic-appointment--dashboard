import { AppointmentStatus, NotificationStatus, NotificationType, Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { prisma } from '../db.js'
import { probeCustomCheckoutDomain, reconcilePendingPayments } from '../payments.js'
import { formatClinicTime, getClinicDateKey } from '../time.js'
import {
  formatWhatsAppNotificationFallbackText,
  getMetaConfiguration,
  parseWhatsAppPayload,
  recordSimulatedWhatsAppMessage,
  sendWhatsAppTemplate,
  sendWhatsAppTextMessage,
  type MetaConfiguration,
} from './meta-whatsapp.js'

type ClaimedNotification = {
  id: string
  type: NotificationType
  payload: Prisma.JsonValue
  attempts: number
}

const maxAttempts = 5
const processingLeaseMs = 5 * 60_000
const defaultWorkerConcurrency = 3
const reminderLookaheadMs = 2 * 60 * 60_000
const periodicScanIntervalMs = 60_000

function getWorkerConcurrency() {
  const configured = Number(process.env.NOTIFICATION_WORKER_CONCURRENCY ?? defaultWorkerConcurrency)
  return Number.isInteger(configured) && configured >= 1 && configured <= 10
    ? configured
    : defaultWorkerConcurrency
}

export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  handler: (item: T) => Promise<void>,
) {
  let nextIndex = 0
  const workerCount = Math.min(concurrency, items.length)
  if (workerCount === 0) return

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex
        nextIndex += 1
        await handler(items[currentIndex])
      }
    }),
  )
}

export async function scanUpcomingAppointmentReminders(
  database: PrismaClient = prisma,
  now = new Date(),
  timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC',
) {
  if (typeof database.appointment?.findMany !== 'function') {
    return { scanned: 0, queued: 0 }
  }

  const windowEnd = new Date(now.getTime() + reminderLookaheadMs)
  const upcoming = await database.appointment.findMany({
    where: {
      status: { in: [AppointmentStatus.CONFIRMED, AppointmentStatus.IN_QUEUE] },
      reminderSentAt: null,
      startTime: { gt: now, lte: windowEnd },
    },
    take: 50,
    select: {
      id: true,
      clinicId: true,
      appointmentDate: true,
      startTime: true,
      tokenNumber: true,
      patientMobile: true,
      patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
      dependant: { select: { fullName: true } },
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { name: true } },
    },
  })

  if (upcoming.length === 0) {
    return { scanned: 0, queued: 0 }
  }

  let queued = 0
  const outboxRows: Prisma.NotificationOutboxCreateManyInput[] = []
  const markIds: string[] = []

  for (const appointment of upcoming) {
    const recipient = appointment.patientMobile || (appointment.patient.whatsappConsent ? appointment.patient.phone : null)
    markIds.push(appointment.id)
    if (!recipient) continue

    const firstName = appointment.dependant?.fullName || appointment.patient.firstName
    outboxRows.push({
      clinicId: (appointment as { clinicId?: string }).clinicId ?? '00000000-0000-4000-8000-000000000099',
      appointmentId: appointment.id,
      type: NotificationType.APPOINTMENT_REMINDER,
      dedupeKey: `reminder:${appointment.id}`,
      payload: {
        to: recipient,
        firstName,
        doctorName: `Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`,
        specialty: appointment.specialty.name,
        appointmentDate: getClinicDateKey(appointment.appointmentDate, 'UTC'),
        appointmentTime: formatClinicTime(appointment.startTime, timeZone),
        tokenNumber: appointment.tokenNumber,
      },
    })
  }

  await database.$transaction(async (tx) => {
    if (outboxRows.length > 0 && typeof tx.notificationOutbox?.createMany === 'function') {
      const created = await tx.notificationOutbox.createMany({
        data: outboxRows,
        skipDuplicates: true,
      })
      queued = created.count
    }

    if (typeof tx.appointment?.updateMany === 'function') {
      await tx.appointment.updateMany({
        where: { id: { in: markIds } },
        data: { reminderSentAt: now },
      })
    }
  })

  return { scanned: upcoming.length, queued }
}

async function claimNotifications(): Promise<ClaimedNotification[]> {
  return prisma.$transaction(async (transaction) => {
    const now = new Date()
    const leaseExpiredBefore = new Date(now.getTime() - processingLeaseMs)
    const ready = await transaction.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id
      FROM clinic_notification_outbox
      WHERE (
        (
          status = 'PENDING'
          AND attempts < ${maxAttempts}
          AND next_attempt_at <= ${now}
        )
        OR (
          status = 'PROCESSING'
          AND locked_at < ${leaseExpiredBefore}
        )
      )
      ORDER BY next_attempt_at, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 15
    `)

    if (ready.length === 0) {
      return []
    }

    await transaction.notificationOutbox.updateMany({
      where: { id: { in: ready.map(({ id }) => id) } },
      data: {
        status: NotificationStatus.PROCESSING,
        lockedAt: now,
        attempts: { increment: 1 },
      },
    })

    const claimed = await transaction.notificationOutbox.findMany({
      where: { id: { in: ready.map(({ id }) => id) } },
      select: { id: true, type: true, payload: true, attempts: true },
    })

    return claimed
  })
}

async function deliverSingleNotification(
  configuration: MetaConfiguration | null,
  notification: ClaimedNotification,
) {
  try {
    const payload = parseWhatsAppPayload(notification.payload)

    if (notification.attempts > maxAttempts) {
      await prisma.notificationOutbox.update({
        where: { id: notification.id },
        data: {
          status: NotificationStatus.FAILED,
          lockedAt: null,
          lastError: 'WhatsApp notification exceeded its retry limit.',
        },
      })
      return
    }

    if (!configuration) {
      recordSimulatedWhatsAppMessage({
        to: payload.to,
        type: notification.type,
        body: formatWhatsAppNotificationFallbackText(notification.type, payload),
      })
      await prisma.notificationOutbox.update({
        where: { id: notification.id },
        data: {
          status: NotificationStatus.SENT,
          channelMode: 'SIMULATED',
          sentAt: new Date(),
          lockedAt: null,
          lastError: null,
        },
      })
      return
    }

    if (
      notification.type === NotificationType.APPOINTMENT_REMINDER
      || notification.type === NotificationType.DOCTOR_CANCELLED
      || notification.type === NotificationType.DISRUPTION_CHOICE
      || notification.type === NotificationType.REFUND_UPDATE
    ) {
      await sendWhatsAppTextMessage(
        configuration,
        payload.to,
        formatWhatsAppNotificationFallbackText(notification.type, payload),
      )
    } else {
      try {
        await sendWhatsAppTemplate(configuration, notification.type, payload)
      } catch (templateError) {
        const templateMessage = templateError instanceof Error ? templateError.message : ''
        const missingTemplate = templateMessage.includes('132001') || templateMessage.includes('Template name does not exist')
        if (!missingTemplate) {
          throw templateError
        }
        await sendWhatsAppTextMessage(
          configuration,
          payload.to,
          formatWhatsAppNotificationFallbackText(notification.type, payload),
        )
      }
    }

    await prisma.notificationOutbox.update({
      where: { id: notification.id },
      data: {
        status: NotificationStatus.SENT,
        channelMode: 'LIVE',
        sentAt: new Date(),
        lockedAt: null,
        lastError: null,
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'WhatsApp template delivery failed.'
    const unrecoverable = message.includes('131030') || message.includes('Recipient phone number not in allowed list')
    const attemptsExhausted = unrecoverable || notification.attempts >= maxAttempts
    const backoffMs = Math.min(30_000 * (2 ** (notification.attempts - 1)), 60 * 60_000)
    await prisma.notificationOutbox.update({
      where: { id: notification.id },
      data: {
        status: attemptsExhausted ? NotificationStatus.FAILED : NotificationStatus.PENDING,
        nextAttemptAt: new Date(Date.now() + backoffMs),
        lockedAt: null,
        lastError: message.slice(0, 500),
      },
    })
    console.error('WhatsApp notification delivery failed:', message)
  }
}

export function startNotificationWorker() {
  const configuration = getMetaConfigurationForWorker()
  const concurrency = getWorkerConcurrency()

  let runningOutbox = false
  let runningMaintenance = false

  const outboxTimer = setInterval(async () => {
    if (runningOutbox) return
    runningOutbox = true
    try {
      const notifications = await claimNotifications()
      await runWithConcurrency(notifications, concurrency, (notification) => deliverSingleNotification(configuration, notification))
    } catch (error) {
      console.error('WhatsApp notification worker failed:', error)
    } finally {
      runningOutbox = false
    }
  }, 5_000)

  if (process.env.NODE_ENV === 'production') {
    void probeCustomCheckoutDomain().catch(() => undefined)
  }

  const maintenanceTimer = setInterval(async () => {
    if (runningMaintenance) return
    runningMaintenance = true
    try {
      await scanUpcomingAppointmentReminders(prisma)
      await reconcilePendingPayments(prisma)
      if (process.env.NODE_ENV === 'production') {
        await probeCustomCheckoutDomain()
      }
    } catch (error) {
      console.error('Scheduled reminder/payment reconciliation worker failed:', error)
    } finally {
      runningMaintenance = false
    }
  }, periodicScanIntervalMs)

  outboxTimer?.unref()
  maintenanceTimer.unref()

  return () => {
    if (outboxTimer) clearInterval(outboxTimer)
    clearInterval(maintenanceTimer)
  }
}

function getMetaConfigurationForWorker() {
  return getMetaConfiguration()
}
