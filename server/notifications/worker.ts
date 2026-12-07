import { NotificationStatus, NotificationType, Prisma } from '../generated/prisma/client.js'
import { prisma } from '../db.js'
import {
  formatWhatsAppNotificationFallbackText,
  getMetaConfiguration,
  parseWhatsAppPayload,
  sendWhatsAppTemplate,
  sendWhatsAppTextMessage,
} from './meta-whatsapp.js'

type ClaimedNotification = {
  id: string
  type: NotificationType
  payload: Prisma.JsonValue
  attempts: number
}

const maxAttempts = 5
const processingLeaseMs = 5 * 60_000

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
      LIMIT 10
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

export function startNotificationWorker() {
  const configuration = getMetaConfigurationForWorker()

  if (!configuration) {
    return () => undefined
  }

  let running = false
  const timer = setInterval(async () => {
    if (running) {
      return
    }

    running = true
    try {
      const notifications = await claimNotifications()

      for (const notification of notifications) {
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
            continue
          }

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
          await prisma.notificationOutbox.update({
            where: { id: notification.id },
            data: {
              status: NotificationStatus.SENT,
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
    } catch (error) {
      console.error('WhatsApp notification worker failed:', error)
    } finally {
      running = false
    }
  }, 5_000)

  timer.unref()
  return () => clearInterval(timer)
}

function getMetaConfigurationForWorker() {
  return getMetaConfiguration()
}
