import bcrypt from 'bcryptjs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { UserRole, type PrismaClient } from './generated/prisma/client.js'
import { z } from 'zod'
import { createConfirmedAppointment } from './booking.js'
import {
  getMetaConfiguration,
  getMetaVerifyToken,
  sendWhatsAppTextMessage,
} from './notifications/meta-whatsapp.js'
import { isSlotConflict, listAvailableSlots } from './slots.js'
import { formatClinicTime, getClinicDateKey } from './time.js'

const timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC'
const maximumBookingDays = 90

const webhookBodySchema = z.object({
  entry: z.array(z.object({
    changes: z.array(z.object({
      value: z.object({
        contacts: z.array(z.object({
          wa_id: z.string().optional(),
          profile: z.object({ name: z.string().optional() }).optional(),
        })).optional(),
        messages: z.array(z.object({
          id: z.string().optional(),
          from: z.string().min(1),
          type: z.string(),
          text: z.object({ body: z.string() }).optional(),
        })).optional(),
      }),
    })),
  })).optional(),
})

export type ParsedBookingRequest = {
  patientName: string
  doctorQuery: string | null
  specialtyQuery: string | null
  appointmentDate: string
  appointmentTime: string | null
}

function addDays(dateKey: string, days: number) {
  const date = new Date(`${dateKey}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function normalizeTime(rawTime: string): string | null {
  const match = rawTime.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i)
  if (!match) return null

  let hour = Number(match[1])
  const minute = Number(match[2] ?? '0')
  const meridiem = match[3]?.toLowerCase()

  if (minute > 59) return null

  if (meridiem === 'pm' && hour < 12) hour += 12
  if (meridiem === 'am' && hour === 12) hour = 0
  if (!meridiem && hour > 23) return null
  if (meridiem && (hour < 0 || hour > 23)) return null

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function splitName(fullName: string) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { firstName: 'WhatsApp', lastName: 'Patient' }
  if (parts.length === 1) return { firstName: parts[0].slice(0, 80), lastName: 'Patient' }
  return {
    firstName: parts[0].slice(0, 80),
    lastName: parts.slice(1).join(' ').slice(0, 80),
  }
}

export function parseWhatsAppBookingMessage(
  rawText: string,
  fallbackName = 'WhatsApp Patient',
  now = new Date(),
  clinicTimeZone = timeZone,
): ParsedBookingRequest {
  const text = rawText.trim()
  const todayKey = getClinicDateKey(now, clinicTimeZone)

  const nameMatch = text.match(/(?:^|[,;\n])\s*(?:patient\s*name|name)\s*[:=-]\s*([^,;\n]+)/i)
    ?? text.match(/\bbook(?:ing)?\s+(?:for|appointment\s+for)\s+([a-zA-Z][a-zA-Z\s.'-]{1,60}?)(?=\s+(?:with|dr\.?|doctor|for|on|at|today|tomorrow|\d{4}-\d{2}-\d{2})|$)/i)
  const doctorMatch = text.match(/(?:^|[,;\n])\s*(?:doctor|dr)\s*[:=-]\s*([^,;\n]+)/i)
    ?? text.match(/\b(?:with\s+)?dr\.?\s+([a-zA-Z][a-zA-Z\s.'-]{1,60}?)(?=\s+(?:on|at|for|today|tomorrow|\d{4}-\d{2}-\d{2})|[,;\n]|$)/i)
  const specialtyMatch = text.match(/(?:^|[,;\n])\s*(?:specialty|department|dept)\s*[:=-]\s*([^,;\n]+)/i)
  const isoDateMatch = text.match(/\b(\d{4}-\d{2}-\d{2})\b/)
  const relativeDateMatch = text.match(/\b(today|tomorrow)\b/i)
  const labeledTimeMatch = text.match(/(?:^|[,;\n])\s*(?:time|slot)\s*[:=-]\s*([^,;\n]+)/i)
  const inlineTimeMatch = text.match(/\b(\d{1,2}:\d{2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm))\b/i)

  let appointmentDate = todayKey
  if (isoDateMatch) {
    appointmentDate = isoDateMatch[1]
  } else if (relativeDateMatch) {
    appointmentDate = relativeDateMatch[1].toLowerCase() === 'tomorrow'
      ? addDays(todayKey, 1)
      : todayKey
  }

  let patientName = nameMatch?.[1]?.trim() || fallbackName.trim() || 'WhatsApp Patient'
  let doctorQuery = doctorMatch?.[1]?.trim().replace(/^dr\.?\s+/i, '') || null
  let specialtyQuery = specialtyMatch?.[1]?.trim() || null
  let appointmentTime = normalizeTime(labeledTimeMatch?.[1] ?? inlineTimeMatch?.[1] ?? '')

  // Support pipe- or comma-delimited shorthand: "Book | Asha Rao | Dr. Gopi S | 2026-12-07 | 15:00"
  if (!doctorQuery && !specialtyQuery && (text.includes('|') || text.split(',').length >= 3)) {
    const delimiter = text.includes('|') ? '|' : ','
    const parts = text.split(delimiter).map((part) => part.trim()).filter(Boolean)
    const cleaned = parts[0]?.toLowerCase() === 'book' ? parts.slice(1) : parts

    for (const part of cleaned) {
      const normalizedPartTime = normalizeTime(part)
      if (/^\d{4}-\d{2}-\d{2}$/.test(part)) {
        appointmentDate = part
      } else if (/^(today|tomorrow)$/i.test(part)) {
        appointmentDate = part.toLowerCase() === 'tomorrow' ? addDays(todayKey, 1) : todayKey
      } else if (normalizedPartTime && !appointmentTime) {
        appointmentTime = normalizedPartTime
      } else if (/^dr\.?\s+/i.test(part) && !doctorQuery) {
        doctorQuery = part.replace(/^dr\.?\s+/i, '').trim()
      } else if (patientName === fallbackName.trim() && !nameMatch) {
        patientName = part
      } else if (!doctorQuery) {
        doctorQuery = part.replace(/^dr\.?\s+/i, '').trim()
      }
    }
  }

  return {
    patientName,
    doctorQuery,
    specialtyQuery,
    appointmentDate,
    appointmentTime,
  }
}

function isWithinBookingWindow(date: string, now = new Date()) {
  const today = getClinicDateKey(now, timeZone)
  const difference = (
    Date.parse(`${date}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)
  ) / 86_400_000

  return Number.isFinite(difference) && difference >= 0 && difference <= maximumBookingDays
}

function tokensEqual(expected: string, provided: string) {
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(provided, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

async function resolveOrCreateWhatsAppPatient(
  prisma: PrismaClient,
  phone: string,
  patientName: string,
) {
  const existing = await prisma.user.findUnique({
    where: { phone },
    select: { id: true, firstName: true, lastName: true, role: true, isActive: true, whatsappConsent: true },
  })

  if (existing) {
    if (!existing.whatsappConsent) {
      await prisma.user.update({
        where: { id: existing.id },
        data: { whatsappConsent: true },
      })
    }
    return existing
  }

  const digits = phone.replace(/\D/g, '')
  const { firstName, lastName } = splitName(patientName)
  const passwordHash = await bcrypt.hash(randomBytes(24).toString('hex'), 10)

  return prisma.user.create({
    data: {
      email: `whatsapp.${digits}@patients.carepoint.local`,
      phone,
      passwordHash,
      firstName,
      lastName,
      role: UserRole.PATIENT,
      whatsappConsent: true,
    },
    select: { id: true, firstName: true, lastName: true, role: true, isActive: true, whatsappConsent: true },
  })
}

async function notifyWhatsAppReply(to: string, message: string) {
  const configuration = getMetaConfiguration()
  if (!configuration) return

  try {
    await sendWhatsAppTextMessage(configuration, to, message)
  } catch (error) {
    console.error('WhatsApp webhook reply failed:', error instanceof Error ? error.message : 'unknown error')
  }
}

export function createWebhookRouter(prisma: PrismaClient) {
  const router = Router()

  router.get('/whatsapp', (request, response) => {
    const mode = request.query['hub.mode']
    const token = request.query['hub.verify_token']
    const challenge = request.query['hub.challenge']
    const expectedToken = getMetaVerifyToken()

    if (
      mode === 'subscribe'
      && expectedToken
      && typeof token === 'string'
      && typeof challenge === 'string'
      && tokensEqual(expectedToken, token)
    ) {
      response.status(200).type('text/plain').send(challenge)
      return
    }

    response.status(403).json({ error: 'Webhook verification failed.' })
  })

  router.post('/whatsapp', async (request, response) => {
    const parsed = webhookBodySchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid webhook payload.' })
      return
    }

    const changeValue = parsed.data.entry?.[0]?.changes?.[0]?.value
    const inboundMessage = changeValue?.messages?.find((entry) => entry.type === 'text' && entry.text?.body)

    if (!inboundMessage || !inboundMessage.text?.body) {
      response.status(200).json({ status: 'ignored' })
      return
    }

    const digits = inboundMessage.from.replace(/\D/g, '')
    if (!digits) {
      response.status(200).json({ status: 'ignored' })
      return
    }

    const phone = `+${digits}`
    const contactName = changeValue?.contacts?.[0]?.profile?.name ?? 'WhatsApp Patient'
    const bookingRequest = parseWhatsAppBookingMessage(inboundMessage.text.body, contactName)

    if ((!bookingRequest.doctorQuery && !bookingRequest.specialtyQuery) || !bookingRequest.appointmentTime) {
      await notifyWhatsAppReply(
        phone,
        'To book an OP appointment, reply with: Name: <Your Name>, Doctor: <Doctor Name>, Date: YYYY-MM-DD, Time: HH:MM (e.g. Name: Asha Rao, Doctor: Gopi S, Date: today, Time: 15:00).',
      )
      response.status(200).json({ status: 'needs_details' })
      return
    }

    if (!isWithinBookingWindow(bookingRequest.appointmentDate)) {
      await notifyWhatsAppReply(
        phone,
        'Appointments can only be booked from today through the next 90 days.',
      )
      response.status(200).json({ status: 'invalid_date' })
      return
    }

    const activeDoctors = await prisma.doctorProfile.findMany({
      where: {
        isAvailable: true,
        user: { isActive: true },
        specialty: { isActive: true },
      },
      include: {
        user: { select: { firstName: true, lastName: true } },
        specialty: { select: { id: true, name: true } },
      },
      orderBy: [{ user: { firstName: 'asc' } }, { user: { lastName: 'asc' } }],
    })

    const matchedDoctors = activeDoctors.filter((doctor) => {
      const fullDoctorName = `${doctor.user.firstName} ${doctor.user.lastName}`.toLowerCase()
      const specialtyName = doctor.specialty.name.toLowerCase()

      if (bookingRequest.doctorQuery) {
        const query = bookingRequest.doctorQuery.toLowerCase()
        return fullDoctorName.includes(query) || query.includes(fullDoctorName)
      }

      if (bookingRequest.specialtyQuery) {
        return specialtyName.includes(bookingRequest.specialtyQuery.toLowerCase())
      }

      return false
    })

    if (matchedDoctors.length === 0) {
      await notifyWhatsAppReply(
        phone,
        'No available doctor matched your request. Please check the doctor or specialty name and try again.',
      )
      response.status(200).json({ status: 'doctor_not_found' })
      return
    }

    const now = new Date()
    let selectedDoctor: (typeof matchedDoctors)[number] | null = null
    let matchedSlot: { startTime: string; endTime: string } | null = null

    for (const candidate of matchedDoctors) {
      const specialtyAvailability = await listAvailableSlots(
        candidate.specialtyId,
        bookingRequest.appointmentDate,
        now,
        timeZone,
        prisma,
      )
      const doctorAvailability = specialtyAvailability.find((entry) => entry.doctorId === candidate.id)
      const slot = doctorAvailability?.availableSlots.find(
        (entry) => formatClinicTime(new Date(entry.startTime), timeZone) === bookingRequest.appointmentTime,
      )

      if (slot) {
        selectedDoctor = candidate
        matchedSlot = slot
        break
      }
    }

    if (!selectedDoctor || !matchedSlot) {
      await notifyWhatsAppReply(
        phone,
        `No open slot was found at ${bookingRequest.appointmentTime} on ${bookingRequest.appointmentDate}. Please choose another time.`,
      )
      response.status(200).json({ status: 'slot_unavailable' })
      return
    }

    try {
      const patient = await resolveOrCreateWhatsAppPatient(prisma, phone, bookingRequest.patientName)
      const result = await createConfirmedAppointment(prisma, {
        patientId: patient.id,
        doctorId: selectedDoctor.id,
        specialtyId: selectedDoctor.specialtyId,
        appointmentDate: bookingRequest.appointmentDate,
        requestedStart: new Date(matchedSlot.startTime),
        timeZone,
      })

      if ('error' in result && result.error) {
        await notifyWhatsAppReply(phone, result.error)
        response.status(200).json({ status: 'conflict', error: result.error })
        return
      }

      const confirmedTime = formatClinicTime(result.appointment.startTime, timeZone)
      const doctorDisplayName = `${result.appointment.doctor.user.firstName} ${result.appointment.doctor.user.lastName}`
      await notifyWhatsAppReply(
        phone,
        `Hi ${result.appointment.patient.firstName}, your Carepoint appointment with Dr. ${doctorDisplayName} is confirmed for ${bookingRequest.appointmentDate} at ${confirmedTime}. Your OP queue number is #${result.appointment.tokenNumber}.`,
      )

      response.status(200).json({
        status: 'booked',
        appointmentId: result.appointment.id,
        tokenNumber: result.appointment.tokenNumber,
        notificationQueued: result.notificationQueued,
      })
    } catch (error) {
      if (isSlotConflict(error)) {
        await notifyWhatsAppReply(phone, 'That appointment slot was booked by another patient. Please pick another time.')
        response.status(200).json({ status: 'conflict' })
        return
      }

      console.error('WhatsApp webhook booking failed:', error instanceof Error ? error.message : 'unknown error')
      response.status(200).json({ status: 'error' })
    }
  })

  return router
}
