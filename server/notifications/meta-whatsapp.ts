import { NotificationType } from '../generated/prisma/client.js'
import { z } from 'zod'
import { metaCircuitBreaker, withExponentialBackoff } from '../resilience.js'

export type WhatsAppPayload = {
  to: string
  firstName: string
  doctorName: string
  specialty: string
  appointmentDate: string
  appointmentTime: string
  tokenNumber: number
  estimatedWaitMinutes?: number
  actionUrl?: string
  note?: string
}
const whatsAppPayloadSchema = z.object({
  to: z.string().min(1).max(20),
  firstName: z.string().min(1).max(80),
  doctorName: z.string().min(1).max(170),
  specialty: z.string().min(1).max(80),
  appointmentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  appointmentTime: z.string().regex(/^\d{2}:\d{2}$/),
  tokenNumber: z.number().int().nonnegative(),
  estimatedWaitMinutes: z.number().int().nonnegative().optional(),
  actionUrl: z.string().max(500).optional(),
  note: z.string().max(500).optional(),
})

export type MetaConfiguration = {
  accessToken: string
  phoneNumberId: string
  graphApiVersion: string
  templates: Record<NotificationType, string>
}

export type InteractiveButton = {
  id: string
  title: string
}

export type InteractiveListRow = {
  id: string
  title: string
  description?: string
}

export type SimulatedWhatsAppEntry = {
  id: string
  to: string
  type: string
  body: string
  createdAt: string
}

const simulatedWhatsAppOutbox: SimulatedWhatsAppEntry[] = []

export function recordSimulatedWhatsAppMessage(entry: Omit<SimulatedWhatsAppEntry, 'id' | 'createdAt'>) {
  const item: SimulatedWhatsAppEntry = {
    id: `sim_${Date.now()}_${simulatedWhatsAppOutbox.length + 1}`,
    ...entry,
    createdAt: new Date().toISOString(),
  }
  simulatedWhatsAppOutbox.unshift(item)
  if (simulatedWhatsAppOutbox.length > 100) {
    simulatedWhatsAppOutbox.length = 100
  }
  return item
}

export function getSimulatedWhatsAppMessages() {
  return [...simulatedWhatsAppOutbox]
}

const configurationKeys = [
  'META_ACCESS_TOKEN',
  'META_PHONE_NUMBER_ID',
  'META_GRAPH_API_VERSION',
  'META_TEMPLATE_BOOKING',
  'META_TEMPLATE_QUEUE_READY',
  'META_TEMPLATE_DELAY_ALERT',
] as const

export function getMetaVerifyToken(environment = process.env): string | null {
  const token = environment.META_VERIFY_TOKEN?.trim() ?? ''
  return token || null
}

export function getMetaConfiguration(environment = process.env): MetaConfiguration | null {
  if (environment.WHATSAPP_SIMULATED_MODE === 'true') {
    return null
  }
  const values = configurationKeys.map((key) => environment[key]?.trim() ?? '')
  const configuredCount = values.filter(Boolean).length

  if (configuredCount === 0) {
    return null
  }

  if (configuredCount !== configurationKeys.length) {
    throw new Error(`Configure all Meta WhatsApp settings: ${configurationKeys.join(', ')}.`)
  }

  return {
    accessToken: values[0],
    phoneNumberId: values[1],
    graphApiVersion: values[2],
    templates: {
      [NotificationType.BOOKING_CONFIRMATION]: values[3],
      [NotificationType.QUEUE_READY]: values[4],
      [NotificationType.DELAY_ALERT]: values[5],
      [NotificationType.APPOINTMENT_REMINDER]: environment.META_TEMPLATE_REMINDER?.trim() || values[3],
      [NotificationType.DOCTOR_CANCELLED]: environment.META_TEMPLATE_DELAY_ALERT?.trim() || values[3],
      [NotificationType.REFUND_UPDATE]: environment.META_TEMPLATE_BOOKING?.trim() || values[3],
      [NotificationType.DISRUPTION_CHOICE]: environment.META_TEMPLATE_DELAY_ALERT?.trim() || values[3],
    },
  }
}

export function parseWhatsAppPayload(value: unknown) {
  return whatsAppPayloadSchema.parse(value)
}

export function format12HourWhatsAppTime(hhmm: string) {
  const [hourStr, minuteStr] = hhmm.split(':')
  const hour24 = Number(hourStr)
  const suffix = hour24 >= 12 ? 'PM' : 'AM'
  const hour12 = hour24 % 12 || 12
  return `${hour12}:${minuteStr} ${suffix}`
}

export function formatWhatsAppNotificationFallbackText(type: NotificationType, payload: WhatsAppPayload) {
  const tokenLabel = payload.tokenNumber > 0 ? `#${payload.tokenNumber}` : 'Held'
  switch (type) {
    case NotificationType.BOOKING_CONFIRMATION:
      return [
        'OP Booking Confirmed!',
        'Status: CONFIRMED',
        `Patient: ${payload.firstName}`,
        `Doctor: ${payload.doctorName} (${payload.specialty})`,
        `Date & Time: ${payload.appointmentDate} at ${format12HourWhatsAppTime(payload.appointmentTime)}`,
        `OP Token Number: ${tokenLabel}`,
      ].join('\n')
    case NotificationType.QUEUE_READY:
      return `Hi ${payload.firstName}, your Carepoint OP Token ${tokenLabel} with ${payload.doctorName} is ready next.`
    case NotificationType.DELAY_ALERT:
      return `Hi ${payload.firstName}, your Carepoint OP Token ${tokenLabel} with ${payload.doctorName} has an updated estimated wait of ${payload.estimatedWaitMinutes ?? 0} min.${payload.actionUrl ? ` Check live status: ${payload.actionUrl}` : ''}`
    case NotificationType.APPOINTMENT_REMINDER:
      return `Reminder: Hi ${payload.firstName}, your Carepoint OP visit with ${payload.doctorName} (${payload.specialty}) is scheduled in about 2 hours at ${format12HourWhatsAppTime(payload.appointmentTime)}. OP Token: ${tokenLabel}.`
    case NotificationType.DOCTOR_CANCELLED:
    case NotificationType.DISRUPTION_CHOICE:
      return `Important update for ${payload.firstName}: ${payload.doctorName}'s session on ${payload.appointmentDate} (${tokenLabel}) was cancelled by clinic admin.${payload.note ? ` Reason: ${payload.note}.` : ''} Choose Reschedule (reuse your payment) or Request Refund via your portal${payload.actionUrl ? `: ${payload.actionUrl}` : ''}.`
    case NotificationType.REFUND_UPDATE:
      return `Refund update for ${payload.firstName} (OP Token ${tokenLabel}): ${payload.note || 'Your refund request status has been updated in Carepoint Clinic.'}`
  }
}

export function templateParameters(type: NotificationType, payload: WhatsAppPayload) {
  const tokenStr = String(payload.tokenNumber)
  switch (type) {
    case NotificationType.BOOKING_CONFIRMATION:
      return [
        payload.firstName,
        payload.appointmentDate,
        payload.appointmentTime,
        tokenStr,
      ]
    case NotificationType.QUEUE_READY:
      return [payload.firstName, tokenStr]
    case NotificationType.DELAY_ALERT:
      return [
        payload.firstName,
        tokenStr,
        String(payload.estimatedWaitMinutes ?? 0),
      ]
    case NotificationType.APPOINTMENT_REMINDER:
      return [
        payload.firstName,
        payload.appointmentDate,
        payload.appointmentTime,
        tokenStr,
      ]
    case NotificationType.DOCTOR_CANCELLED:
    case NotificationType.DISRUPTION_CHOICE:
    case NotificationType.REFUND_UPDATE:
      return [payload.firstName, payload.appointmentDate, tokenStr]
  }
}

async function postWhatsAppMessage(
  configuration: MetaConfiguration,
  payload: Record<string, unknown>,
  errorLabel: string,
) {
  await metaCircuitBreaker.execute(() => withExponentialBackoff(async () => {
    const response = await fetch(
      `https://graph.facebook.com/${configuration.graphApiVersion}/${configuration.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${configuration.accessToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          ...payload,
        }),
      },
    )

    if (!response.ok) {
      const errorBody = typeof response.text === 'function' ? await response.text().catch(() => '') : ''
      throw new Error(`${errorLabel} with HTTP ${response.status}${errorBody ? `: ${errorBody.slice(0, 300)}` : '.'}`)
    }
  }, { maxRetries: 2, baseDelayMs: 200 }))
}

export async function sendWhatsAppTemplate(
  configuration: MetaConfiguration,
  type: NotificationType,
  payload: WhatsAppPayload,
) {
  await postWhatsAppMessage(
    configuration,
    {
      to: payload.to,
      type: 'template',
      template: {
        name: configuration.templates[type],
        language: { code: 'en_US' },
        components: [{
          type: 'body',
          parameters: templateParameters(type, payload).map((text) => ({
            type: 'text',
            text,
          })),
        }],
      },
    },
    'Meta WhatsApp request failed',
  )
}

export async function sendWhatsAppTextMessage(
  configuration: MetaConfiguration,
  to: string,
  body: string,
) {
  await postWhatsAppMessage(
    configuration,
    {
      to,
      type: 'text',
      text: { body },
    },
    'Meta WhatsApp text reply failed',
  )
}

export async function sendWhatsAppInteractiveButtons(
  configuration: MetaConfiguration,
  to: string,
  bodyText: string,
  buttons: InteractiveButton[],
) {
  await postWhatsAppMessage(
    configuration,
    {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText.slice(0, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map((button) => ({
            type: 'reply',
            reply: {
              id: button.id.slice(0, 256),
              title: button.title.slice(0, 20),
            },
          })),
        },
      },
    },
    'Meta WhatsApp interactive button reply failed',
  )
}

export function uniqueWhatsAppListTitles(titles: string[]) {
  const seenCounts = new Map<string, number>()

  return titles.map((rawTitle) => {
    const base = rawTitle.trim().slice(0, 24) || 'Option'
    const count = (seenCounts.get(base) ?? 0) + 1
    seenCounts.set(base, count)

    if (count === 1) {
      return base
    }

    const suffix = ` (${count})`
    return `${base.slice(0, Math.max(1, 24 - suffix.length))}${suffix}`
  })
}

export async function sendWhatsAppInteractiveList(
  configuration: MetaConfiguration,
  to: string,
  {
    headerText,
    bodyText,
    buttonLabel,
    sectionTitle,
    rows,
  }: {
    headerText?: string
    bodyText: string
    buttonLabel: string
    sectionTitle: string
    rows: InteractiveListRow[]
  },
) {
  const trimmedRows = rows.slice(0, 10)
  const uniqueTitles = uniqueWhatsAppListTitles(trimmedRows.map((row) => row.title))

  await postWhatsAppMessage(
    configuration,
    {
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        ...(headerText ? { header: { type: 'text', text: headerText.slice(0, 60) } } : {}),
        body: { text: bodyText.slice(0, 1024) },
        action: {
          button: buttonLabel.slice(0, 20),
          sections: [{
            title: sectionTitle.slice(0, 24),
            rows: trimmedRows.map((row, index) => ({
              id: row.id.slice(0, 200),
              title: uniqueTitles[index],
              ...(row.description ? { description: row.description.slice(0, 72) } : {}),
            })),
          }],
        },
      },
    },
    'Meta WhatsApp interactive list reply failed',
  )
}
