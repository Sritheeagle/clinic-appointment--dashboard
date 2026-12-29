import bcrypt from 'bcryptjs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { AppointmentStatus, BookingSource, UserRole, type PrismaClient } from './generated/prisma/client.js'
import { z } from 'zod'
import { createConfirmedAppointment } from './booking.js'
import {
  getMetaConfiguration,
  getMetaVerifyToken,
  recordSimulatedWhatsAppMessage,
  sendWhatsAppInteractiveButtons,
  sendWhatsAppInteractiveList,
  sendWhatsAppTextMessage,
} from './notifications/meta-whatsapp.js'
import {
  buildPublicCheckoutUrl,
  checkWhatsAppPaymentStatusByPhone,
  confirmPendingUpiByPhoneAndUtr,
  formatAmountInr,
  formatWhatsAppUpiPaymentBlock,
  getConsultationFeePaise,
  initiateAppointmentPayment,
  isPaymentRequiredBeforeConfirm,
} from './payments.js'
import { sanitizePlainText } from './security.js'
import { isSlotConflict, listAvailableSlots } from './slots.js'
import { formatClinicTime, getClinicDateKey } from './time.js'

const timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC'
const maximumBookingDays = 90
const hardResetCommands = /^(cancel|reset|restart|start fresh|start over)$/i
const greetingCommands = /^(hi|hello|hey|start|menu|book|op)$/i
const availabilityCommands = /^(yes|op availability|availability)$/i
const emergencyCommands = /^(emergency|emergency op|urgent)$/i
const familyCommands = /^(family|family op|dependant|dependant op|dependent)$/i
const helpDeskCommands = /^(contact staff|help desk|helpdesk|help|support|staff|agent|human)$/i
const myOpTokenCommands = /^(?:my\s*(?:op\s*)?token|op\s*status|appointment\s*status|my\s*receipt|receipt)$/i
const paymentStatusCheckCommands = /^(?:paid|payment(?:\s*(?:done|status|check|verified?))?|upi\s*done|check\s*payment|verify\s*payment|check\s*status)$/i

function extractUtrFromWhatsAppMessage(rawBody: string) {
  const trimmed = rawBody.trim()
  if (!trimmed) return ''

  // Explicit UTR / Reference prefix anywhere at start (e.g. "UTR 412345678901", "Paid UTR: 4123 4567 8901")
  const prefixed = trimmed.match(/^(?:paid|upi|payment|done)?\s*(?:utr|ref(?:erence)?|txn(?:\s*id)?)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9\s-]{10,36})$/i)
  if (prefixed?.[1]) {
    const normalized = prefixed[1].replace(/[\s-]+/g, '')
    if (/^[A-Za-z0-9]{12,32}$/.test(normalized)) {
      return normalized
    }
  }

  // Standalone 12-digit numeric UTR (allowing spaces like "4123 4567 8901" or trailing "paid"/"done")
  const standalone = trimmed.match(/^(?:paid\s+)?(\d(?:[\s-]?\d){11})(?:\s+(?:paid|done|ok))?$/i)
  if (standalone?.[1]) {
    const digitsOnly = standalone[1].replace(/[\s-]+/g, '')
    if (/^\d{12}$/.test(digitsOnly)) {
      return digitsOnly
    }
  }

  return ''
}
const acknowledgmentCommands = /^(?:ok(?:ay)?\s+)?(?:thank\s*you(?:\s+(?:so|very)\s+much)?|thanks(?:\s+(?:a\s+lot|so\s+much|very\s+much))?|thx|ty|tq|ok|okay|k|noted|got\s*it|done|great|good|nice|awesome|fine|alright|bye|goodbye|welcome|🙏+|👍+|👌+)[!.\s]*$/i
const errorFallbackButtons = [
  { id: 'op_availability', title: 'OP Availability' },
  { id: 'help_desk', title: 'Contact Staff' },
]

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
          interactive: z.object({
            type: z.string(),
            button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
            list_reply: z.object({ id: z.string(), title: z.string() }).optional(),
          }).optional(),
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

function normalizeMobileNumber(rawMobile: string): string | null {
  const digits = rawMobile.replace(/\D/g, '')
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    return `+91${digits}`
  }
  if (/^[1-9]\d{7,14}$/.test(digits)) {
    return `+${digits}`
  }
  return null
}

function format12HourTime(hhmm: string) {
  const [hourStr, minuteStr] = hhmm.split(':')
  const hour24 = Number(hourStr)
  const suffix = hour24 >= 12 ? 'PM' : 'AM'
  const hour12 = hour24 % 12 || 12
  return `${hour12}:${minuteStr} ${suffix}`
}

function normalizeGenderInput(rawGender: string): 'Male' | 'Female' | 'Other' | null {
  const normalized = rawGender.trim().toLowerCase()
  if (normalized === 'gender_male' || /^(m|male|man|boy)$/.test(normalized)) {
    return 'Male'
  }
  if (normalized === 'gender_female' || /^(f|female|woman|girl)$/.test(normalized)) {
    return 'Female'
  }
  if (normalized === 'gender_other' || /^(o|other|non[- ]?binary|prefer not to say)$/.test(normalized)) {
    return 'Other'
  }
  return null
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

function isPlaceholderPatientName(firstName: string, lastName: string) {
  return firstName.trim().toLowerCase() === 'whatsapp'
    && ['test', 'patient'].includes(lastName.trim().toLowerCase())
}

function namesMatch(providedName: string, existingFirstName: string, existingLastName: string) {
  const normalizedProvided = providedName.trim().toLowerCase().replace(/\s+/g, ' ')
  const normalizedFirst = existingFirstName.trim().toLowerCase()
  const normalizedFull = `${existingFirstName} ${existingLastName}`.trim().toLowerCase().replace(/\s+/g, ' ')

  return normalizedProvided === normalizedFull
    || normalizedProvided === normalizedFirst
    || (normalizedFirst.length >= 2 && normalizedProvided.startsWith(`${normalizedFirst} `))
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

async function clearSession(prisma: PrismaClient, phone: string) {
  if (!prisma.whatsAppBookingSession) return
  await prisma.whatsAppBookingSession.deleteMany({ where: { phone } })
}

async function markSessionCompleted(
  prisma: PrismaClient,
  {
    phone,
    doctorId,
    appointmentDate,
    appointmentTime,
    patientName,
    patientGender,
    patientAge,
    patientMobile,
    dependantId = null,
    isEmergency = false,
  }: {
    phone: string
    doctorId: string
    appointmentDate: string
    appointmentTime: string
    patientName: string
    patientGender: string | null
    patientAge: number | null
    patientMobile: string
    dependantId?: string | null
    isEmergency?: boolean
  },
) {
  if (!prisma.whatsAppBookingSession) return

  await prisma.whatsAppBookingSession.upsert({
    where: { phone },
    create: {
      phone,
      step: 'COMPLETED',
      doctorId,
      appointmentDate,
      appointmentTime,
      isEmergency,
      dependantId,
      patientName,
      patientGender,
      patientAge,
      patientMobile,
    },
    update: {
      step: 'COMPLETED',
      doctorId,
      appointmentDate,
      appointmentTime,
      isEmergency,
      dependantId,
      pendingRelationship: null,
      pendingVitals: null,
      patientName,
      patientGender,
      patientAge,
      patientMobile,
    },
  })
}

async function sendSafeWhatsApp(
  action: (configuration: NonNullable<ReturnType<typeof getMetaConfiguration>>) => Promise<void>,
  fallbackText?: { to: string; body: string },
) {
  const configuration = getMetaConfiguration()
  if (!configuration) {
    if (fallbackText && process.env.WHATSAPP_SIMULATED_MODE === 'true') {
      recordSimulatedWhatsAppMessage({ to: fallbackText.to, type: 'WHATSAPP_BOT', body: fallbackText.body })
    }
    return
  }

  try {
    await action(configuration)
  } catch (error) {
    console.error('WhatsApp webhook reply failed:', error instanceof Error ? error.message : 'unknown error')
    if (fallbackText) {
      try {
        await sendWhatsAppTextMessage(configuration, fallbackText.to, fallbackText.body)
      } catch (fallbackError) {
        console.error(
          'WhatsApp fallback text reply failed:',
          fallbackError instanceof Error ? fallbackError.message : 'unknown error',
        )
      }
    }
  }
}

async function notifyWhatsAppReply(to: string, message: string) {
  await sendSafeWhatsApp((configuration) => sendWhatsAppTextMessage(configuration, to, message), { to, body: message })
}

async function sendGenderPrompt(to: string, bodyText: string) {
  await sendSafeWhatsApp(
    (configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      to,
      bodyText,
      [
        { id: 'gender_male', title: 'Male' },
        { id: 'gender_female', title: 'Female' },
        { id: 'gender_other', title: 'Other' },
      ],
    ),
    { to, body: bodyText },
  )
}

async function findAvailableDoctorsWithSlots(prisma: PrismaClient, targetDate: string, now = new Date()) {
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

  if (activeDoctors.length === 0) return []

  const specialtyIds = [...new Set(activeDoctors.map((doctor) => doctor.specialtyId))]
  const availabilityBySpecialty = await Promise.all(
    specialtyIds.map((specialtyId) => listAvailableSlots(specialtyId, targetDate, now, timeZone, prisma)),
  )
  const slotsByDoctorId = new Map<string, Array<{ startTime: string; endTime: string }>>()

  for (const specialtyDoctors of availabilityBySpecialty) {
    for (const doctorEntry of specialtyDoctors) {
      slotsByDoctorId.set(doctorEntry.doctorId, doctorEntry.availableSlots)
    }
  }

  return activeDoctors
    .map((doctor) => ({
      doctorId: doctor.id,
      specialtyId: doctor.specialtyId,
      doctorName: `${doctor.user.firstName} ${doctor.user.lastName}`,
      specialtyName: doctor.specialty.name,
      availableSlots: slotsByDoctorId.get(doctor.id) ?? [],
    }))
    .filter((entry) => entry.availableSlots.length > 0)
}

async function findReturningPatientProfile(prisma: PrismaClient, phone: string) {
  if (typeof prisma.user?.findUnique !== 'function' || typeof prisma.appointment?.findFirst !== 'function') {
    return null
  }

  const existingUser = await prisma.user.findUnique({
    where: { phone },
    select: { id: true, firstName: true, lastName: true, role: true },
  })
  if (!existingUser || isPlaceholderPatientName(existingUser.firstName, existingUser.lastName)) {
    return null
  }

  const lastCompleted = await prisma.appointment.findFirst({
    where: { patientId: existingUser.id, status: AppointmentStatus.COMPLETED },
    orderBy: [{ appointmentDate: 'desc' }, { startTime: 'desc' }],
    select: {
      doctorId: true,
      patientGender: true,
      patientAge: true,
      patientMobile: true,
      specialty: { select: { name: true } },
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
    },
  })

  if (!lastCompleted || typeof lastCompleted.doctorId !== 'string') {
    return null
  }

  return {
    userId: existingUser.id,
    fullName: `${existingUser.firstName} ${existingUser.lastName}`.trim(),
    firstName: existingUser.firstName,
    lastDoctorId: lastCompleted.doctorId,
    patientGender: lastCompleted.patientGender ?? null,
    patientAge: lastCompleted.patientAge ?? null,
    patientMobile: lastCompleted.patientMobile ?? phone,
  }
}

async function ensurePrimaryWhatsAppUser(prisma: PrismaClient, phone: string, contactName: string) {
  const existing = await prisma.user.findUnique({
    where: { phone },
    select: { id: true, firstName: true, lastName: true, whatsappConsent: true },
  })
  if (existing) {
    return existing
  }

  const digits = phone.replace(/\D/g, '')
  const { firstName, lastName } = splitName(contactName)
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
    select: { id: true, firstName: true, lastName: true, whatsappConsent: true },
  })
}

async function triggerHelpDeskHandoff(
  prisma: PrismaClient,
  {
    phone,
    contactName,
    lastMessage,
    botStep,
  }: {
    phone: string
    contactName: string
    lastMessage: string
    botStep: string | null
  },
) {
  const existingUser = typeof prisma.user?.findUnique === 'function'
    ? await prisma.user.findUnique({
      where: { phone },
      select: { id: true, firstName: true, lastName: true },
    })
    : null

  const resolvedName = existingUser && !isPlaceholderPatientName(existingUser.firstName, existingUser.lastName)
    ? `${existingUser.firstName} ${existingUser.lastName}`.trim()
    : contactName

  if (typeof prisma.helpDeskTicket?.create === 'function') {
    await prisma.helpDeskTicket.create({
      data: {
        userId: existingUser?.id ?? null,
        phone,
        patientName: resolvedName,
        lastMessage: lastMessage.slice(0, 1000),
        botStep,
        status: 'OPEN',
      },
    })
  }

  if (prisma.whatsAppBookingSession) {
    await prisma.whatsAppBookingSession.upsert({
      where: { phone },
      create: {
        phone,
        step: 'HELP_DESK',
        doctorId: null,
        appointmentDate: null,
        appointmentTime: null,
        isEmergency: false,
        dependantId: null,
        patientName: resolvedName,
      },
      update: {
        step: 'HELP_DESK',
        patientName: resolvedName,
      },
    })
  }

  await notifyWhatsAppReply(
    phone,
    'Our Carepoint staff team has been notified and will reach out to you shortly. Send "Reset" anytime if you wish to return to the automated booking bot.',
  )
  return { status: 'help_desk_halted' as const }
}

async function sendGreetingQuickReply(to: string, firstName: string) {
  const greetingText = `Hi ${firstName}! Welcome to Carepoint Clinic.\nChoose OP Availability, Emergency OP, or Family OP below — or reply "Contact Staff" anytime for our Help Desk.`
  await sendSafeWhatsApp(
    (configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      to,
      greetingText,
      [
        { id: 'op_availability', title: 'OP Availability' },
        { id: 'emergency_op', title: 'Emergency OP' },
        { id: 'family_op', title: 'Family OP' },
      ],
    ),
    { to, body: greetingText },
  )
}

async function sendEmergencyDoctorList(prisma: PrismaClient, to: string) {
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

  if (activeDoctors.length === 0) {
    return triggerHelpDeskHandoff(prisma, {
      phone: to,
      contactName: 'WhatsApp Patient',
      lastMessage: 'Emergency OP requested with no available doctors online.',
      botStep: 'EMERGENCY_NO_DOCTOR',
    })
  }

  const rows = activeDoctors.slice(0, 10).map((doctor) => ({
    id: `emg_doc:${doctor.id}`,
    title: `Dr. ${doctor.user.firstName} ${doctor.user.lastName}`.slice(0, 24),
    description: `${doctor.specialty.name} · Urgent Priority`.slice(0, 72),
  }))

  await sendSafeWhatsApp(
    (configuration) => sendWhatsAppInteractiveList(
      configuration,
      to,
      {
        headerText: 'Emergency OP Priority',
        bodyText: 'Select the doctor to assign an immediate top-priority Emergency OP token:',
        buttonLabel: 'Select Doctor',
        sectionTitle: 'Available Doctors',
        rows,
      },
    ),
    {
      to,
      body: `Emergency OP: Select a doctor:\n${rows.map((r, i) => `${i + 1}. ${r.title} (${r.description})`).join('\n')}`,
    },
  )

  return { status: 'emergency_doctor_list_sent' as const, doctorCount: rows.length }
}

async function startEmergencyIntake(prisma: PrismaClient, phone: string, doctorId: string) {
  const doctor = await prisma.doctorProfile.findUnique({
    where: { id: doctorId },
    include: {
      user: { select: { isActive: true, firstName: true, lastName: true } },
      specialty: { select: { id: true, name: true, isActive: true } },
    },
  })

  if (!doctor || !doctor.isAvailable || !doctor.user.isActive || !doctor.specialty.isActive) {
    await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      phone,
      'That doctor is unavailable for Emergency OP right now.',
      errorFallbackButtons,
    ))
    return { status: 'doctor_unavailable' as const }
  }

  const now = new Date()
  const todayKey = getClinicDateKey(now, timeZone)
  const timeHHMM = formatClinicTime(now, timeZone)
  const returning = await findReturningPatientProfile(prisma, phone)

  if (returning) {
    await prisma.whatsAppBookingSession.upsert({
      where: { phone },
      create: {
        phone,
        step: 'AWAITING_EMERGENCY_VITALS',
        doctorId,
        appointmentDate: todayKey,
        appointmentTime: timeHHMM,
        isEmergency: true,
        dependantId: null,
        patientName: returning.fullName,
        patientGender: returning.patientGender,
        patientAge: returning.patientAge,
        patientMobile: returning.patientMobile,
      },
      update: {
        step: 'AWAITING_EMERGENCY_VITALS',
        doctorId,
        appointmentDate: todayKey,
        appointmentTime: timeHHMM,
        isEmergency: true,
        dependantId: null,
        patientName: returning.fullName,
        patientGender: returning.patientGender,
        patientAge: returning.patientAge,
        patientMobile: returning.patientMobile,
      },
    })
    await notifyWhatsAppReply(
      phone,
      `EMERGENCY OP with Dr. ${doctor.user.firstName} ${doctor.user.lastName} (${doctor.specialty.name}).\n\nPlease reply with basic patient vitals and urgent symptoms (e.g. Temp 102F, BP 140/90, chest pain) to confirm top priority immediately.`,
    )
    return { status: 'collecting_emergency_vitals' as const }
  }

  await prisma.whatsAppBookingSession.upsert({
    where: { phone },
    create: {
      phone,
      step: 'AWAITING_NAME',
      doctorId,
      appointmentDate: todayKey,
      appointmentTime: timeHHMM,
      isEmergency: true,
      dependantId: null,
      patientName: null,
      patientGender: null,
      patientAge: null,
      patientMobile: null,
    },
    update: {
      step: 'AWAITING_NAME',
      doctorId,
      appointmentDate: todayKey,
      appointmentTime: timeHHMM,
      isEmergency: true,
      dependantId: null,
      pendingRelationship: null,
      pendingVitals: null,
      patientName: null,
      patientGender: null,
      patientAge: null,
      patientMobile: null,
    },
  })

  await notifyWhatsAppReply(
    phone,
    `EMERGENCY OP with Dr. ${doctor.user.firstName} ${doctor.user.lastName} (${doctor.specialty.name}).\n\nStep 1/5: Please reply with the patient's full name.`,
  )
  return { status: 'collecting_name' as const, isEmergency: true }
}

async function startFamilyOpFlow(prisma: PrismaClient, phone: string, contactName: string) {
  const existingUser = typeof prisma.user?.findUnique === 'function'
    ? await prisma.user.findUnique({ where: { phone }, select: { id: true } })
    : null

  const dependants = existingUser && typeof prisma.dependant?.findMany === 'function'
    ? await prisma.dependant.findMany({
      where: { userId: existingUser.id },
      select: { id: true, fullName: true, relationship: true, age: true, gender: true },
      orderBy: { createdAt: 'asc' },
    })
    : []

  if (prisma.whatsAppBookingSession) {
    await prisma.whatsAppBookingSession.upsert({
      where: { phone },
      create: {
        phone,
        step: 'AWAITING_FAMILY_CHOICE',
        doctorId: null,
        appointmentDate: null,
        appointmentTime: null,
        isEmergency: false,
        dependantId: null,
        patientName: contactName,
      },
      update: {
        step: 'AWAITING_FAMILY_CHOICE',
        doctorId: null,
        appointmentDate: null,
        appointmentTime: null,
        isEmergency: false,
        dependantId: null,
        pendingRelationship: null,
        pendingVitals: null,
      },
    })
  }

  const rows = [
    ...dependants.slice(0, 9).map((dep) => ({
      id: `dep:${dep.id}`,
      title: dep.fullName.slice(0, 24),
      description: [dep.relationship, dep.gender, dep.age ? `Age ${dep.age}` : null].filter(Boolean).join(' · ').slice(0, 72),
    })),
    {
      id: 'dep_add',
      title: 'Add family member',
      description: 'Register a new dependant profile (Child, Parent, Spouse, etc.)',
    },
  ]

  await sendSafeWhatsApp(
    (configuration) => sendWhatsAppInteractiveList(
      configuration,
      phone,
      {
        headerText: 'Family OP Booking',
        bodyText: dependants.length > 0
          ? 'Select a saved family member or add a new dependant profile:'
          : 'Add your family member profile to book a Family OP appointment:',
        buttonLabel: 'Choose Member',
        sectionTitle: 'Family Members',
        rows,
      },
    ),
    {
      to: phone,
      body: dependants.length > 0
        ? 'Select a saved family member or reply "Add" to register a new dependant.'
        : 'Reply with the family member\'s full name or tap Add family member to get started.',
    },
  )

  return { status: 'family_list_sent' as const, dependantCount: dependants.length }
}

async function resolveAvailableDoctorsForWindow(
  prisma: PrismaClient,
  startDate: string,
  now = new Date(),
) {
  let targetDate = startDate
  let availableDoctors = await findAvailableDoctorsWithSlots(prisma, targetDate, now)

  if (availableDoctors.length === 0) {
    for (let offset = 1; offset <= 7; offset += 1) {
      const candidateKey = addDays(startDate, offset)
      const candidateDoctors = await findAvailableDoctorsWithSlots(prisma, candidateKey, now)
      if (candidateDoctors.length > 0) {
        targetDate = candidateKey
        availableDoctors = candidateDoctors
        break
      }
    }
  }

  return { targetDate, availableDoctors }
}

function findMatchingDoctor(
  availableDoctors: Awaited<ReturnType<typeof findAvailableDoctorsWithSlots>>,
  doctorQuery: string | null,
  specialtyQuery: string | null,
) {
  return availableDoctors.find((doctor) => {
    if (doctorQuery) {
      const query = doctorQuery.toLowerCase()
      const name = doctor.doctorName.toLowerCase()
      return name.includes(query) || query.includes(name)
    }
    if (specialtyQuery) {
      return doctor.specialtyName.toLowerCase().includes(specialtyQuery.toLowerCase())
    }
    return false
  })
}

async function sendDoctorList(prisma: PrismaClient, to: string, now = new Date()) {
  const todayKey = getClinicDateKey(now, timeZone)
  const [{ targetDate, availableDoctors }, returning] = await Promise.all([
    resolveAvailableDoctorsForWindow(prisma, todayKey, now),
    findReturningPatientProfile(prisma, to),
  ])

  if (availableDoctors.length === 0) {
    await sendSafeWhatsApp(
      (configuration) => sendWhatsAppInteractiveButtons(
        configuration,
        to,
        'No doctors have open OP slots in the next 7 days. Please check back later or contact our staff for help.',
        errorFallbackButtons,
      ),
      { to, body: 'No doctors have open OP slots in the next 7 days. Please check back later.' },
    )
    return { status: 'no_doctors_available' as const }
  }

  const orderedDoctors = returning
    ? [
      ...availableDoctors.filter((entry) => entry.doctorId === returning.lastDoctorId),
      ...availableDoctors.filter((entry) => entry.doctorId !== returning.lastDoctorId),
    ]
    : availableDoctors

  const rows = orderedDoctors.slice(0, 10).map((doctor) => {
    const isLastVisit = returning?.lastDoctorId === doctor.doctorId
    const prefix = isLastVisit ? 'Last visit · ' : ''
    return {
      id: `doc:${doctor.doctorId}:${targetDate}`,
      title: `Dr. ${doctor.doctorName}`.slice(0, 24),
      description: `${prefix}${doctor.specialtyName} · ${doctor.availableSlots.length} slot${doctor.availableSlots.length === 1 ? '' : 's'} on ${targetDate}`.slice(0, 72),
    }
  })

  const fallbackDoctorsText = [
    `Available OP Doctors for ${targetDate}:`,
    ...availableDoctors.slice(0, 10).map(
      (doctor, index) => `${index + 1}. Dr. ${doctor.doctorName} (${doctor.specialtyName}) · ${doctor.availableSlots.length} open slots`,
    ),
    'Reply with doctor name and time (e.g. "Book Dr. Name 10:00") to reserve.',
  ].join('\n')

  await sendSafeWhatsApp(
    (configuration) => sendWhatsAppInteractiveList(
      configuration,
      to,
      {
        headerText: 'Available OP Doctors',
        bodyText: `Choose a doctor with open OP slots for ${targetDate}:`,
        buttonLabel: 'Select Doctor',
        sectionTitle: 'Doctors',
        rows,
      },
    ),
    { to, body: fallbackDoctorsText },
  )

  return { status: 'doctor_list_sent' as const, date: targetDate, doctorCount: rows.length }
}

async function sendDoctorSlotsList(
  prisma: PrismaClient,
  to: string,
  doctorId: string,
  appointmentDate: string,
  now = new Date(),
) {
  const doctor = await prisma.doctorProfile.findUnique({
    where: { id: doctorId },
    include: {
      user: { select: { isActive: true, firstName: true, lastName: true } },
      specialty: { select: { id: true, name: true, isActive: true } },
    },
  })

  if (!doctor || !doctor.isAvailable || !doctor.user.isActive || !doctor.specialty.isActive) {
    await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      to,
      'That doctor is currently unavailable. Tap below to pick another doctor or contact staff.',
      errorFallbackButtons,
    ))
    return { status: 'doctor_unavailable' as const }
  }

  const specialtyDoctors = await listAvailableSlots(doctor.specialtyId, appointmentDate, now, timeZone, prisma)
  const doctorEntry = specialtyDoctors.find((entry) => entry.doctorId === doctor.id)
  const availableSlots = doctorEntry?.availableSlots ?? []

  if (availableSlots.length === 0) {
    await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      to,
      `Dr. ${doctor.user.firstName} ${doctor.user.lastName} has no open slots left on ${appointmentDate}. Tap below to choose another doctor or contact staff.`,
      errorFallbackButtons,
    ))
    return { status: 'slot_unavailable' as const }
  }

  const doctorDisplayName = `${doctor.user.firstName} ${doctor.user.lastName}`
  const rows = availableSlots.slice(0, 10).map((slot) => {
    const time24 = formatClinicTime(new Date(slot.startTime), timeZone)
    return {
      id: `slot:${doctor.id}:${appointmentDate}:${time24}`,
      title: `${format12HourTime(time24)} (${time24})`.slice(0, 24),
      description: `Dr. ${doctorDisplayName} · ${doctor.specialty.name}`.slice(0, 72),
    }
  })

  const fallbackSlotsText = [
    `Open slots for Dr. ${doctorDisplayName} (${doctor.specialty.name}) on ${appointmentDate}:`,
    ...rows.map((row, index) => `${index + 1}. ${row.title}`),
    `Reply "Book Dr. ${doctorDisplayName} on ${appointmentDate} at ${format12HourTime(formatClinicTime(new Date(availableSlots[0].startTime), timeZone))}" to book.`,
  ].join('\n')

  await sendSafeWhatsApp(
    (configuration) => sendWhatsAppInteractiveList(
      configuration,
      to,
      {
        headerText: `Dr. ${doctorDisplayName}`.slice(0, 60),
        bodyText: `Select an open ${doctor.specialty.name} time slot on ${appointmentDate}:`,
        buttonLabel: 'Select Slot',
        sectionTitle: 'Available Slots',
        rows,
      },
    ),
    { to, body: fallbackSlotsText },
  )

  return { status: 'slot_list_sent' as const, date: appointmentDate, slotCount: rows.length }
}

async function startSlotIntakeCollection(
  prisma: PrismaClient,
  {
    phone,
    doctorId,
    appointmentDate,
    appointmentTime,
  }: {
    phone: string
    doctorId: string
    appointmentDate: string
    appointmentTime: string
  },
) {
  if (!isWithinBookingWindow(appointmentDate)) {
    await notifyWhatsAppReply(
      phone,
      'Appointments can only be booked from today through the next 90 days.',
    )
    return { status: 'invalid_date' as const }
  }

  const doctor = await prisma.doctorProfile.findUnique({
    where: { id: doctorId },
    include: {
      user: { select: { isActive: true, firstName: true, lastName: true } },
      specialty: { select: { id: true, name: true, isActive: true } },
    },
  })

  if (!doctor || !doctor.isAvailable || !doctor.user.isActive || !doctor.specialty.isActive) {
    await notifyWhatsAppReply(phone, 'The selected doctor is no longer available. Send Hi to view active doctors.')
    return { status: 'doctor_not_found' as const }
  }

  const now = new Date()
  const specialtyDoctors = await listAvailableSlots(doctor.specialtyId, appointmentDate, now, timeZone, prisma)
  const doctorAvailability = specialtyDoctors.find((entry) => entry.doctorId === doctor.id)
  const matchedSlot = doctorAvailability?.availableSlots.find(
    (entry) => formatClinicTime(new Date(entry.startTime), timeZone) === appointmentTime,
  )

  if (!matchedSlot) {
    await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      phone,
      `The ${appointmentTime} slot on ${appointmentDate} is no longer available. Tap below to choose another slot.`,
      errorFallbackButtons,
    ))
    return { status: 'slot_unavailable' as const }
  }

  const existingSession = prisma.whatsAppBookingSession
    ? await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
    : null

  // Family OP: jump straight to health issue for the selected dependant
  if (existingSession?.dependantId) {
    await prisma.whatsAppBookingSession.upsert({
      where: { phone },
      create: {
        phone,
        step: 'AWAITING_HEALTH_ISSUE',
        doctorId,
        appointmentDate,
        appointmentTime,
        isEmergency: false,
        dependantId: existingSession.dependantId,
        patientName: existingSession.patientName,
        patientGender: existingSession.patientGender,
        patientAge: existingSession.patientAge,
        patientMobile: phone,
      },
      update: {
        step: 'AWAITING_HEALTH_ISSUE',
        doctorId,
        appointmentDate,
        appointmentTime,
        isEmergency: false,
        patientMobile: phone,
      },
    })

    await notifyWhatsAppReply(
      phone,
      `Selected Dr. ${doctor.user.firstName} ${doctor.user.lastName} on ${appointmentDate} at ${format12HourTime(appointmentTime)} for ${existingSession.patientName ?? 'family member'}.\n\nPlease briefly describe the health issue or symptoms to confirm the Family OP booking.`,
    )
    return { status: 'collecting_health_issue' as const, dependantId: existingSession.dependantId }
  }

  // Returning Patient Shortcut: pre-fill Name, Gender, Age, Mobile from latest COMPLETED visit
  const returning = await findReturningPatientProfile(prisma, phone)
  if (returning) {
    await prisma.whatsAppBookingSession.upsert({
      where: { phone },
      create: {
        phone,
        step: 'AWAITING_HEALTH_ISSUE',
        doctorId,
        appointmentDate,
        appointmentTime,
        isEmergency: false,
        dependantId: null,
        patientName: returning.fullName,
        patientGender: returning.patientGender,
        patientAge: returning.patientAge,
        patientMobile: returning.patientMobile,
      },
      update: {
        step: 'AWAITING_HEALTH_ISSUE',
        doctorId,
        appointmentDate,
        appointmentTime,
        isEmergency: false,
        dependantId: null,
        pendingRelationship: null,
        pendingVitals: null,
        patientName: returning.fullName,
        patientGender: returning.patientGender,
        patientAge: returning.patientAge,
        patientMobile: returning.patientMobile,
      },
    })

    const summaryParts = [
      returning.fullName,
      returning.patientGender,
      returning.patientMobile,
    ].filter(Boolean)
    await notifyWhatsAppReply(
      phone,
      `Welcome back, ${returning.firstName}! Selected Dr. ${doctor.user.firstName} ${doctor.user.lastName} on ${appointmentDate} at ${format12HourTime(appointmentTime)}.\nPre-filled your details (${summaryParts.join(' · ')}).\n\nReply with your current Health Issue to confirm your OP booking right away.`,
    )
    return { status: 'collecting_health_issue' as const, returningPatientShortcut: true }
  }

  await prisma.whatsAppBookingSession.upsert({
    where: { phone },
    create: {
      phone,
      step: 'AWAITING_NAME',
      doctorId,
      appointmentDate,
      appointmentTime,
      isEmergency: false,
      dependantId: null,
      patientName: null,
      patientGender: null,
      patientAge: null,
      patientMobile: null,
    },
    update: {
      step: 'AWAITING_NAME',
      doctorId,
      appointmentDate,
      appointmentTime,
      isEmergency: false,
      dependantId: null,
      pendingRelationship: null,
      pendingVitals: null,
      patientName: null,
      patientGender: null,
      patientAge: null,
      patientMobile: null,
    },
  })

  await notifyWhatsAppReply(
    phone,
    `Selected Dr. ${doctor.user.firstName} ${doctor.user.lastName} on ${appointmentDate} at ${format12HourTime(appointmentTime)}.\n\nStep 1/5: Please reply with the patient's full name.`,
  )

  return { status: 'collecting_name' as const }
}

async function finalizeWhatsAppBooking(
  prisma: PrismaClient,
  {
    senderPhone,
    patientName,
    patientGender = null,
    patientAge = null,
    patientMobile,
    healthIssue = null,
    vitals = null,
    isEmergency = false,
    dependantId = null,
    doctorId,
    appointmentDate,
    appointmentTime,
  }: {
    senderPhone: string
    patientName: string
    patientGender?: string | null
    patientAge?: number | null
    patientMobile: string
    healthIssue?: string | null
    vitals?: string | null
    isEmergency?: boolean
    dependantId?: string | null
    doctorId: string
    appointmentDate: string
    appointmentTime: string
  },
) {
  if (!isWithinBookingWindow(appointmentDate)) {
    await notifyWhatsAppReply(
      senderPhone,
      'Appointments can only be booked from today through the next 90 days.',
    )
    return { status: 'invalid_date' as const }
  }

  const existingByMobile = await prisma.user.findUnique({
    where: { phone: patientMobile },
    select: { id: true, firstName: true, lastName: true, role: true, isActive: true, whatsappConsent: true },
  })
  const isPlaceholderRecord = Boolean(
    existingByMobile && isPlaceholderPatientName(existingByMobile.firstName, existingByMobile.lastName),
  )

  if (
    !dependantId
    && existingByMobile
    && !isPlaceholderRecord
    && !namesMatch(patientName, existingByMobile.firstName, existingByMobile.lastName)
  ) {
    const storedName = `${existingByMobile.firstName} ${existingByMobile.lastName}`.trim()
    await clearSession(prisma, senderPhone)
    await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      senderPhone,
      `Mismatch Alert: The name "${patientName}" does not match our clinic record for ${patientMobile} (${storedName}). Please check your details, try again, or contact staff.`,
      errorFallbackButtons,
    ))
    return {
      status: 'mismatch' as const,
      reason: 'Provided patient details do not match existing clinic records.',
    }
  }

  const doctor = await prisma.doctorProfile.findUnique({
    where: { id: doctorId },
    include: {
      user: { select: { isActive: true, firstName: true, lastName: true } },
      specialty: { select: { id: true, name: true, isActive: true } },
    },
  })

  if (!doctor || !doctor.isAvailable || !doctor.user.isActive || !doctor.specialty.isActive) {
    await notifyWhatsAppReply(senderPhone, 'The selected doctor is no longer available. Send Hi to view active doctors.')
    return { status: 'doctor_not_found' as const }
  }

  const now = new Date()
  let requestedStart = now
  if (!isEmergency) {
    const specialtyDoctors = await listAvailableSlots(doctor.specialtyId, appointmentDate, now, timeZone, prisma)
    const doctorAvailability = specialtyDoctors.find((entry) => entry.doctorId === doctor.id)
    const matchedSlot = doctorAvailability?.availableSlots.find(
      (entry) => formatClinicTime(new Date(entry.startTime), timeZone) === appointmentTime,
    )

    if (!matchedSlot) {
      await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
        configuration,
        senderPhone,
        `The ${appointmentTime} slot on ${appointmentDate} is no longer available. Tap below to choose another slot.`,
        errorFallbackButtons,
      ))
      return { status: 'slot_unavailable' as const }
    }
    requestedStart = new Date(matchedSlot.startTime)
  }

  try {
    let patient = existingByMobile
    const paymentRequired = isPaymentRequiredBeforeConfirm()
    const isVerifiedSenderMatch = isEmergency || Boolean(dependantId) || patientMobile === senderPhone || Boolean(existingByMobile)
    const bookingStatus = paymentRequired
      ? AppointmentStatus.PENDING
      : (isVerifiedSenderMatch ? AppointmentStatus.CONFIRMED : AppointmentStatus.PENDING)

    if (!patient) {
      const digits = patientMobile.replace(/\D/g, '')
      const { firstName, lastName } = splitName(patientName)
      const passwordHash = await bcrypt.hash(randomBytes(24).toString('hex'), 10)
      patient = await prisma.user.create({
        data: {
          email: `whatsapp.${digits}@patients.carepoint.local`,
          phone: patientMobile,
          passwordHash,
          firstName,
          lastName,
          role: UserRole.PATIENT,
          whatsappConsent: true,
        },
        select: { id: true, firstName: true, lastName: true, role: true, isActive: true, whatsappConsent: true },
      })
    } else if (isPlaceholderRecord || !patient.whatsappConsent) {
      const placeholderNameUpdate = isPlaceholderRecord ? splitName(patientName) : {}
      await prisma.user.update({
        where: { id: patient.id },
        data: { whatsappConsent: true, ...placeholderNameUpdate },
      })
    }

    const result = await createConfirmedAppointment(prisma, {
      patientId: patient.id,
      doctorId: doctor.id,
      specialtyId: doctor.specialtyId,
      appointmentDate,
      requestedStart,
      timeZone,
      status: bookingStatus,
      source: BookingSource.WHATSAPP,
      isEmergency,
      dependantId,
      patientGender,
      patientAge,
      patientMobile,
      healthIssue,
      vitals,
    })

    if (('error' in result && result.error) || !('appointment' in result) || !result.appointment) {
      await clearSession(prisma, senderPhone)
      const errText = ('error' in result && result.error) ? result.error : 'Unable to book slot.'
      await notifyWhatsAppReply(senderPhone, errText)
      return { status: 'conflict' as const, error: errText }
    }

    const confirmedTime = formatClinicTime(result.appointment.startTime, timeZone)
    const doctorDisplayName = `${result.appointment.doctor.user.firstName} ${result.appointment.doctor.user.lastName}`
    const dependantRelationship = (result.appointment as { dependant?: { relationship?: string } | null }).dependant?.relationship ?? null
    const detailParts = [dependantRelationship, patientGender, patientAge ? `Age ${patientAge}` : null].filter(Boolean)
    const ageLabel = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : ''

    await markSessionCompleted(prisma, {
      phone: senderPhone,
      doctorId: doctor.id,
      appointmentDate,
      appointmentTime: confirmedTime,
      patientName,
      patientGender,
      patientAge,
      patientMobile,
      dependantId,
      isEmergency,
    })

    const feePaise = getConsultationFeePaise(isEmergency)
    const payInit = await initiateAppointmentPayment(prisma, {
      appointmentId: result.appointment.id,
      userId: patient.id,
      amountPaise: feePaise,
      sendWhatsAppLink: false,
    }).catch(() => null)
    const initiatedPayment = payInit && 'payment' in payInit ? payInit.payment : null
    const checkoutUrl = buildPublicCheckoutUrl(result.appointment.id)
    const paymentLinkUrl = initiatedPayment?.paymentLinkUrl || checkoutUrl
    const paymentDetailsBlock = bookingStatus === AppointmentStatus.PENDING || !isEmergency
      ? `\n${formatWhatsAppUpiPaymentBlock({
        amountPaise: initiatedPayment?.amountPaise ?? feePaise,
        tokenNumber: result.appointment.tokenNumber ?? 0,
        paymentLinkUrl,
        checkoutUrl,
        isEmergency,
      })}`
      : `\nExpress Pay Link (optional — never delays emergency care): ${checkoutUrl}`

    if (bookingStatus === AppointmentStatus.PENDING) {
      const paymentLinkNote = paymentRequired
        ? (paymentLinkUrl
          ? `Complete INR ${formatAmountInr(initiatedPayment?.amountPaise ?? feePaise)} via Razorpay (PhonePe / Paytm / GPay / Online Banking) to confirm your slot and receive your OP Token:${paymentDetailsBlock}`
          : `Clinic verification is in progress for ${patientMobile}.`)
        : `Clinic verification is in progress for ${patientMobile}.${paymentDetailsBlock}`

      const holdLabel = result.appointment.tokenNumber
        ? `Ref Token #${result.appointment.tokenNumber}`
        : `Hold Ref ${result.appointment.id.slice(0, 8).toUpperCase()}`
      await notifyWhatsAppReply(
        senderPhone,
        `Status: PENDING ${paymentRequired ? 'PAYMENT' : 'VERIFICATION'}\nYour booking for ${sanitizePlainText(patientName, 80)}${ageLabel} with Dr. ${doctorDisplayName} on ${appointmentDate} at ${format12HourTime(confirmedTime)} is held (${holdLabel}).\n${paymentLinkNote}`,
      )

      return {
        status: 'pending' as const,
        bookingStatus: AppointmentStatus.PENDING,
        appointmentId: result.appointment.id,
        tokenNumber: result.appointment.tokenNumber,
        notificationQueued: result.notificationQueued,
        ...(paymentLinkUrl ? { paymentLinkUrl } : {}),
      }
    }

    const headerLine = isEmergency
      ? 'URGENT EMERGENCY CARE GUIDANCE: If life-threatening, call 108 or go directly to the Emergency Desk immediately — emergency assistance never requires waiting in a paid queue.\n\nEMERGENCY OP CONFIRMED\nPriority: HIGH (Top of Queue)'
      : 'Status: CONFIRMED'
    await notifyWhatsAppReply(
      senderPhone,
      `${headerLine}\nPatient: ${patientName}${ageLabel}\nDoctor: Dr. ${doctorDisplayName} (${result.appointment.specialty.name})\nDate & Time: ${appointmentDate} at ${format12HourTime(confirmedTime)}\nOP Token Number: #${result.appointment.tokenNumber}${vitals ? `\nVitals: ${vitals}` : ''}${healthIssue && healthIssue !== vitals ? `\nHealth Issue: ${healthIssue}` : ''}${paymentDetailsBlock}`,
    )

    return {
      status: 'booked' as const,
      bookingStatus: AppointmentStatus.CONFIRMED,
      isEmergency,
      dependantId,
      appointmentId: result.appointment.id,
      tokenNumber: result.appointment.tokenNumber,
      notificationQueued: result.notificationQueued,
      ...(paymentLinkUrl ? { paymentLinkUrl } : {}),
    }
  } catch (error) {
    await clearSession(prisma, senderPhone)
    if (isSlotConflict(error)) {
      await notifyWhatsAppReply(senderPhone, 'That appointment slot was booked by another patient. Send Hi to pick another time.')
      return { status: 'conflict' as const }
    }

    console.error('WhatsApp webhook booking failed:', error instanceof Error ? error.stack ?? error.message : 'unknown error')
    await notifyWhatsAppReply(senderPhone, 'We could not complete your booking right now. Please try again or send Hi to restart.')
    return { status: 'error' as const }
  }
}

type BookingSessionState = {
  phone: string
  step: string
  doctorId: string | null
  appointmentDate: string | null
  appointmentTime: string | null
  isEmergency?: boolean
  dependantId?: string | null
  pendingRelationship?: string | null
  pendingVitals?: string | null
  patientName: string | null
  patientGender?: string | null
  patientAge: number | null
  patientMobile: string | null
}

async function promptForRecoveredStep(prisma: PrismaClient, session: BookingSessionState, targetStep: string) {
  await prisma.whatsAppBookingSession.update({
    where: { phone: session.phone },
    data: { step: targetStep },
  })

  if (targetStep === 'AWAITING_NAME') {
    await notifyWhatsAppReply(session.phone, 'Resuming booking: Please reply with the patient\'s full name.')
    return { status: 'collecting_name' as const }
  }
  if (targetStep === 'AWAITING_GENDER' || targetStep === 'AWAITING_DEP_GENDER') {
    await sendGenderPrompt(session.phone, 'Resuming booking: Please select or reply with gender (Male, Female, or Other).')
    return { status: 'collecting_gender' as const }
  }
  if (targetStep === 'AWAITING_AGE' || targetStep === 'AWAITING_DEP_AGE') {
    await notifyWhatsAppReply(session.phone, 'Resuming booking: Please enter the patient\'s age (1–120).')
    return { status: 'collecting_age' as const }
  }
  if (targetStep === 'AWAITING_MOBILE') {
    await notifyWhatsAppReply(session.phone, 'Resuming booking: Please enter the patient\'s mobile number (e.g. +919876543210).')
    return { status: 'collecting_mobile' as const }
  }
  if (targetStep === 'AWAITING_EMERGENCY_VITALS') {
    await notifyWhatsAppReply(session.phone, 'Resuming Emergency OP: Please share basic patient vitals & urgent symptoms.')
    return { status: 'collecting_emergency_vitals' as const }
  }
  if (targetStep === 'AWAITING_DEP_NAME') {
    await notifyWhatsAppReply(session.phone, 'Resuming Family OP: Please enter the family member\'s full name.')
    return { status: 'collecting_dependant_name' as const }
  }
  if (targetStep === 'AWAITING_DEP_RELATION') {
    await notifyWhatsAppReply(session.phone, 'Resuming Family OP: Please reply with relationship (e.g. Child, Spouse, Parent).')
    return { status: 'collecting_dependant_relation' as const }
  }
  if (targetStep === 'AWAITING_FAMILY_CHOICE') {
    return startFamilyOpFlow(prisma, session.phone, session.patientName ?? 'WhatsApp Patient')
  }
  if (targetStep === 'AWAITING_FAMILY_SLOT') {
    return sendDoctorList(prisma, session.phone)
  }
  await notifyWhatsAppReply(session.phone, 'Resuming booking: Briefly describe the patient\'s health issue or symptoms.')
  return { status: 'collecting_health_issue' as const }
}

async function handleSessionStep(
  prisma: PrismaClient,
  session: BookingSessionState,
  text: string,
  contactName = 'WhatsApp Patient',
) {
  const input = text.trim()

  if (session.step === 'HELP_DESK') {
    if (typeof prisma.helpDeskTicket?.create === 'function') {
      await prisma.helpDeskTicket.create({
        data: {
          phone: session.phone,
          patientName: session.patientName ?? contactName,
          lastMessage: input.slice(0, 1000),
          botStep: 'HELP_DESK',
          status: 'OPEN',
        },
      })
    }
    await notifyWhatsAppReply(
      session.phone,
      'Your message was added for our Carepoint staff team. A staff member will reply shortly, or send "Reset" to return to automated booking.',
    )
    return { status: 'help_desk_halted' as const }
  }

  if (session.step.startsWith('RESUME:')) {
    const recoveredStep = session.step.slice('RESUME:'.length)
    if (/^(continue|continue booking|resume|yes)$/i.test(input)) {
      return promptForRecoveredStep(prisma, session, recoveredStep)
    }
    if (/^(start fresh|restart|no)$/i.test(input)) {
      await clearSession(prisma, session.phone)
      await sendGreetingQuickReply(session.phone, splitName(contactName).firstName)
      return { status: 'greeting_sent' as const }
    }
    // User directly entered data for the previous step; restore and process it!
    const restoredSession = { ...session, step: recoveredStep }
    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: recoveredStep },
    })
    return handleSessionStep(prisma, restoredSession, text, contactName)
  }

  if (session.step === 'AWAITING_FAMILY_CHOICE') {
    if (/^(add|add family|add new|new)$/i.test(input)) {
      await prisma.whatsAppBookingSession.update({
        where: { phone: session.phone },
        data: { step: 'AWAITING_DEP_NAME', patientName: null, patientGender: null, patientAge: null },
      })
      await notifyWhatsAppReply(session.phone, 'Family OP (1/4): Please enter the family member\'s full name.')
      return { status: 'collecting_dependant_name' as const }
    }
    await startFamilyOpFlow(prisma, session.phone, contactName)
    return { status: 'family_list_sent' as const }
  }

  if (session.step === 'AWAITING_DEP_NAME') {
    if (input.length < 2 || input.length > 120 || /^\d+$/.test(input)) {
      await notifyWhatsAppReply(session.phone, 'Please enter a valid family member full name (at least 2 letters).')
      return { status: 'collecting_dependant_name' as const }
    }
    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_DEP_RELATION', patientName: input },
    })
    await notifyWhatsAppReply(session.phone, 'Family OP (2/4): What is the relationship (e.g. Child, Spouse, Parent, Sibling)?')
    return { status: 'collecting_dependant_relation' as const }
  }

  if (session.step === 'AWAITING_DEP_RELATION') {
    if (input.length < 2 || input.length > 50 || /^\d+$/.test(input)) {
      await notifyWhatsAppReply(session.phone, 'Please enter a valid relationship (e.g. Child, Spouse, Parent).')
      return { status: 'collecting_dependant_relation' as const }
    }
    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_DEP_GENDER', pendingRelationship: input },
    })
    await sendGenderPrompt(session.phone, 'Family OP (3/4): Select or reply with the family member\'s gender (Male, Female, or Other).')
    return { status: 'collecting_gender' as const }
  }

  if (session.step === 'AWAITING_DEP_GENDER') {
    const normalizedGender = normalizeGenderInput(input)
    if (!normalizedGender) {
      await sendGenderPrompt(session.phone, 'Please select or reply with Male, Female, or Other.')
      return { status: 'collecting_gender' as const }
    }
    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_DEP_AGE', patientGender: normalizedGender },
    })
    await notifyWhatsAppReply(session.phone, 'Family OP (4/4): Enter the family member\'s age (1–120).')
    return { status: 'collecting_dependant_age' as const }
  }

  if (session.step === 'AWAITING_DEP_AGE') {
    const age = Number(input.replace(/[^\d]/g, ''))
    if (!Number.isInteger(age) || age < 1 || age > 120) {
      await notifyWhatsAppReply(session.phone, 'Please enter a valid age between 1 and 120.')
      return { status: 'collecting_dependant_age' as const }
    }

    const guardian = await ensurePrimaryWhatsAppUser(prisma, session.phone, contactName)
    let dependantId: string | null = null
    if (typeof prisma.dependant?.create === 'function') {
      const created = await prisma.dependant.create({
        data: {
          userId: guardian.id,
          fullName: session.patientName ?? 'Family Member',
          relationship: session.pendingRelationship ?? 'Family',
          gender: session.patientGender ?? null,
          age,
        },
        select: { id: true },
      })
      dependantId = created.id
    }

    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: {
        step: 'AWAITING_FAMILY_SLOT',
        dependantId,
        patientAge: age,
        patientMobile: session.phone,
      },
    })

    await notifyWhatsAppReply(
      session.phone,
      `Saved ${session.patientName ?? 'family member'} (${session.pendingRelationship ?? 'Family'}). Now choose a doctor and OP slot:`,
    )
    return sendDoctorList(prisma, session.phone)
  }

  if (session.step === 'AWAITING_NAME') {
    if (input.length < 2 || input.length > 120 || /^\d+$/.test(input)) {
      await notifyWhatsAppReply(session.phone, 'Please enter a valid patient full name (at least 2 letters).')
      return { status: 'collecting_name' as const }
    }

    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_GENDER', patientName: input },
    })
    await sendGenderPrompt(
      session.phone,
      'Step 2/5: Please select or reply with the patient\'s gender (Male, Female, or Other).',
    )
    return { status: 'collecting_gender' as const }
  }

  if (session.step === 'AWAITING_GENDER') {
    const normalizedGender = normalizeGenderInput(input)
    if (!normalizedGender) {
      await sendGenderPrompt(
        session.phone,
        'Please select or reply with a valid gender: Male, Female, or Other.',
      )
      return { status: 'collecting_gender' as const }
    }

    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_AGE', patientGender: normalizedGender },
    })
    await notifyWhatsAppReply(session.phone, 'Step 3/5: Please enter the patient\'s age (1–120).')
    return { status: 'collecting_age' as const }
  }

  if (session.step === 'AWAITING_AGE') {
    const age = Number(input.replace(/[^\d]/g, ''))
    if (!Number.isInteger(age) || age < 1 || age > 120) {
      await notifyWhatsAppReply(session.phone, 'Please enter a valid age between 1 and 120.')
      return { status: 'collecting_age' as const }
    }

    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_MOBILE', patientAge: age },
    })
    await notifyWhatsAppReply(session.phone, 'Step 4/5: Please enter the patient\'s mobile number (e.g. +919876543210 or 9876543210).')
    return { status: 'collecting_mobile' as const }
  }

  if (session.step === 'AWAITING_MOBILE') {
    const normalized = normalizeMobileNumber(input)
    if (!normalized) {
      await notifyWhatsAppReply(session.phone, 'Please enter a valid mobile number with country code or 10 digits (e.g. +919876543210).')
      return { status: 'collecting_mobile' as const }
    }

    const nextStep = session.isEmergency ? 'AWAITING_EMERGENCY_VITALS' : 'AWAITING_HEALTH_ISSUE'
    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: nextStep, patientMobile: normalized },
    })
    await notifyWhatsAppReply(
      session.phone,
      session.isEmergency
        ? 'Step 5/5 (EMERGENCY): Share basic patient vitals & urgent symptoms (e.g. Temp 102F, BP 140/90, chest pain).'
        : 'Step 5/5: Briefly describe the patient\'s health issue or symptoms.',
    )
    return { status: session.isEmergency ? 'collecting_emergency_vitals' as const : 'collecting_health_issue' as const }
  }

  if (session.step === 'AWAITING_EMERGENCY_VITALS') {
    if (input.length < 2 || input.length > 1000) {
      await notifyWhatsAppReply(session.phone, 'Please share basic vitals or urgent symptoms (at least 2 characters).')
      return { status: 'collecting_emergency_vitals' as const }
    }

    if (!session.doctorId || !session.appointmentDate || !session.appointmentTime) {
      return sendEmergencyDoctorList(prisma, session.phone)
    }

    return finalizeWhatsAppBooking(prisma, {
      senderPhone: session.phone,
      patientName: session.patientName ?? contactName,
      patientGender: session.patientGender ?? null,
      patientAge: session.patientAge,
      patientMobile: session.patientMobile ?? session.phone,
      healthIssue: input,
      vitals: input,
      isEmergency: true,
      dependantId: session.dependantId ?? null,
      doctorId: session.doctorId,
      appointmentDate: session.appointmentDate,
      appointmentTime: session.appointmentTime,
    })
  }

  if (session.step === 'AWAITING_HEALTH_ISSUE') {
    if (input.length < 2 || input.length > 1000) {
      await notifyWhatsAppReply(session.phone, 'Please enter a brief description of the health issue (at least 2 characters).')
      return { status: 'collecting_health_issue' as const }
    }

    if (!session.doctorId || !session.appointmentDate || !session.appointmentTime) {
      return sendDoctorList(prisma, session.phone)
    }

    return finalizeWhatsAppBooking(prisma, {
      senderPhone: session.phone,
      patientName: session.patientName ?? 'WhatsApp Patient',
      patientGender: session.patientGender ?? null,
      patientAge: session.patientAge,
      patientMobile: session.patientMobile ?? session.phone,
      healthIssue: input,
      isEmergency: Boolean(session.isEmergency),
      dependantId: session.dependantId ?? null,
      doctorId: session.doctorId,
      appointmentDate: session.appointmentDate,
      appointmentTime: session.appointmentTime,
    })
  }

  if (session.step === 'COMPLETED') {
    if (
      availabilityCommands.test(input)
      || emergencyCommands.test(input)
      || familyCommands.test(input)
      || helpDeskCommands.test(input)
    ) {
      await clearSession(prisma, session.phone)
      return null
    }

    const parsedDirect = parseWhatsAppBookingMessage(input, session.patientName ?? 'WhatsApp Patient')
    if ((parsedDirect.doctorQuery || parsedDirect.specialtyQuery) && parsedDirect.appointmentTime) {
      await clearSession(prisma, session.phone)
      return null
    }

    const savedTimeLabel = session.appointmentTime ? format12HourTime(session.appointmentTime) : ''
    await notifyWhatsAppReply(
      session.phone,
      `You're welcome! Your Carepoint OP appointment on ${session.appointmentDate ?? 'today'}${savedTimeLabel ? ` at ${savedTimeLabel}` : ''} is saved. Send "Hi" anytime if you need to book another visit.`,
    )
    return { status: 'acknowledged' as const }
  }

  await clearSession(prisma, session.phone)
  return null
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
    const inboundMessage = changeValue?.messages?.find(
      (entry) => (entry.type === 'text' && entry.text?.body) || (entry.type === 'interactive' && entry.interactive),
    )

    if (!inboundMessage) {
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
    const firstName = splitName(contactName).firstName

    // 1. Handle Meta Interactive Replies (Quick Reply buttons & List selections)
    if (inboundMessage.type === 'interactive' && inboundMessage.interactive) {
      const buttonReply = inboundMessage.interactive.button_reply
      const listReply = inboundMessage.interactive.list_reply

      if (buttonReply) {
        const normalizedButton = buttonReply.id.toLowerCase()
        const normalizedTitle = buttonReply.title.trim().toLowerCase()

        if (normalizedButton === 'help_desk' || normalizedTitle === 'contact staff' || normalizedTitle === 'help desk') {
          const currentSession = prisma.whatsAppBookingSession
            ? await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
            : null
          const result = await triggerHelpDeskHandoff(prisma, {
            phone,
            contactName,
            lastMessage: `Clicked ${buttonReply.title}`,
            botStep: currentSession?.step ?? 'MENU',
          })
          response.status(200).json(result)
          return
        }

        if (normalizedButton === 'session_resume' || normalizedTitle === 'continue booking') {
          if (prisma.whatsAppBookingSession) {
            const currentSession = await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
            if (currentSession) {
              const targetStep = currentSession.step.startsWith('RESUME:')
                ? currentSession.step.slice('RESUME:'.length)
                : currentSession.step
              const result = await promptForRecoveredStep(prisma, currentSession, targetStep)
              response.status(200).json(result)
              return
            }
          }
        }

        if (normalizedButton === 'session_restart' || normalizedTitle === 'start fresh') {
          await clearSession(prisma, phone)
          await sendGreetingQuickReply(phone, firstName)
          response.status(200).json({ status: 'greeting_sent' })
          return
        }

        if (
          normalizedButton.startsWith('gender_')
          || ['male', 'female', 'other'].includes(normalizedTitle)
        ) {
          if (prisma.whatsAppBookingSession) {
            const activeSession = await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
            if (activeSession?.step === 'AWAITING_GENDER' || activeSession?.step === 'AWAITING_DEP_GENDER') {
              const sessionResult = await handleSessionStep(
                prisma,
                activeSession,
                buttonReply.title || buttonReply.id,
                contactName,
              )
              if (sessionResult) {
                response.status(200).json(sessionResult)
                return
              }
            }
          }
        }

        if (normalizedButton === 'emergency_op' || normalizedTitle === 'emergency op') {
          await clearSession(prisma, phone)
          const result = await sendEmergencyDoctorList(prisma, phone)
          response.status(200).json(result)
          return
        }

        if (normalizedButton === 'family_op' || normalizedTitle === 'family op') {
          const result = await startFamilyOpFlow(prisma, phone, contactName)
          response.status(200).json(result)
          return
        }

        if (normalizedButton === 'dep_add' || normalizedTitle === 'add family member') {
          if (prisma.whatsAppBookingSession) {
            await prisma.whatsAppBookingSession.upsert({
              where: { phone },
              create: { phone, step: 'AWAITING_DEP_NAME', doctorId: null, appointmentDate: null, appointmentTime: null },
              update: { step: 'AWAITING_DEP_NAME', doctorId: null, appointmentDate: null, appointmentTime: null, dependantId: null },
            })
          }
          await notifyWhatsAppReply(phone, 'Family OP (1/4): Please enter the family member\'s full name.')
          response.status(200).json({ status: 'collecting_dependant_name' })
          return
        }

        if (
          normalizedButton === 'op_availability'
          || normalizedButton === 'op_yes'
          || normalizedTitle === 'yes'
          || normalizedTitle === 'op availability'
        ) {
          await clearSession(prisma, phone)
          const result = await sendDoctorList(prisma, phone)
          response.status(200).json(result)
          return
        }
      }

      if (listReply) {
        if (listReply.id === 'dep_add') {
          if (prisma.whatsAppBookingSession) {
            await prisma.whatsAppBookingSession.upsert({
              where: { phone },
              create: { phone, step: 'AWAITING_DEP_NAME', doctorId: null, appointmentDate: null, appointmentTime: null },
              update: { step: 'AWAITING_DEP_NAME', doctorId: null, appointmentDate: null, appointmentTime: null, dependantId: null },
            })
          }
          await notifyWhatsAppReply(phone, 'Family OP (1/4): Please enter the family member\'s full name.')
          response.status(200).json({ status: 'collecting_dependant_name' })
          return
        }

        if (listReply.id.startsWith('dep:')) {
          const dependantId = listReply.id.slice(4)
          const dependant = typeof prisma.dependant?.findUnique === 'function'
            ? await prisma.dependant.findUnique({
              where: { id: dependantId },
              select: { id: true, fullName: true, relationship: true, gender: true, age: true },
            })
            : null

          if (!dependant) {
            await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
              configuration,
              phone,
              'That saved family member profile could not be loaded.',
              errorFallbackButtons,
            ))
            response.status(200).json({ status: 'dependant_not_found' })
            return
          }

          if (prisma.whatsAppBookingSession) {
            await prisma.whatsAppBookingSession.upsert({
              where: { phone },
              create: {
                phone,
                step: 'AWAITING_FAMILY_SLOT',
                dependantId: dependant.id,
                patientName: dependant.fullName,
                patientGender: dependant.gender,
                patientAge: dependant.age,
                patientMobile: phone,
              },
              update: {
                step: 'AWAITING_FAMILY_SLOT',
                dependantId: dependant.id,
                patientName: dependant.fullName,
                patientGender: dependant.gender,
                patientAge: dependant.age,
                patientMobile: phone,
              },
            })
          }
          const result = await sendDoctorList(prisma, phone)
          response.status(200).json(result)
          return
        }

        if (listReply.id.startsWith('emg_doc:')) {
          const doctorId = listReply.id.slice('emg_doc:'.length)
          const result = await startEmergencyIntake(prisma, phone, doctorId)
          response.status(200).json(result)
          return
        }

        if (listReply.id.startsWith('doc:')) {
          const [, doctorId, appointmentDate] = listReply.id.split(':')
          if (doctorId && appointmentDate) {
            const currentSession = prisma.whatsAppBookingSession
              ? await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
              : null
            if (!currentSession?.dependantId) {
              await clearSession(prisma, phone)
            }
            const result = await sendDoctorSlotsList(prisma, phone, doctorId, appointmentDate)
            response.status(200).json(result)
            return
          }
        }

        if (listReply.id.startsWith('slot:')) {
          const match = listReply.id.match(/^slot:([^:]+):(\d{4}-\d{2}-\d{2}):(\d{2}:\d{2})$/)
          if (match) {
            const [, doctorId, appointmentDate, appointmentTime] = match
            const result = await startSlotIntakeCollection(prisma, {
              phone,
              doctorId,
              appointmentDate,
              appointmentTime,
            })
            response.status(200).json(result)
            return
          }
        }
      }

      await sendGreetingQuickReply(phone, firstName)
      response.status(200).json({ status: 'greeting_sent' })
      return
    }

    // 2. Handle Text Messages: Hard Reset -> Help Desk -> Session Recovery -> Active Intake Session -> Direct Menu/Booking
    const rawBody = inboundMessage.text?.body?.trim() ?? ''

    if (hardResetCommands.test(rawBody)) {
      await clearSession(prisma, phone)
      await sendGreetingQuickReply(phone, firstName)
      response.status(200).json({ status: 'greeting_sent' })
      return
    }

    const activeSession = prisma.whatsAppBookingSession
      ? await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
      : null

    const extractedUtr = extractUtrFromWhatsAppMessage(rawBody)
    const isTextInputBookingStep = Boolean(
      activeSession && /^AWAITING_(?:NAME|GENDER|AGE|MOBILE|HEALTH_ISSUE|DEP_)/.test(activeSession.step),
    )
    if (extractedUtr && !isTextInputBookingStep) {
      const utrResult = await confirmPendingUpiByPhoneAndUtr(prisma, {
        phone,
        utr: extractedUtr,
      })
      if ('error' in utrResult) {
        const errorMessage = utrResult.error ?? 'Unable to confirm UPI UTR reference.'
        await notifyWhatsAppReply(phone, errorMessage)
        response.status(200).json({ status: 'utr_rejected', error: errorMessage })
        return
      }
      await clearSession(prisma, phone)
      const confirmedAppointment = utrResult.body.appointment
      const doctorUser = (confirmedAppointment as { doctor?: { user?: { firstName: string; lastName: string } } } | null)?.doctor?.user
      const specialtyName = (confirmedAppointment as { specialty?: { name?: string } } | null)?.specialty?.name
      const tokenText = confirmedAppointment?.tokenNumber ? `OP Token #${confirmedAppointment.tokenNumber}` : 'Your OP Token'
      const doctorLine = doctorUser ? `\nDoctor: Dr. ${doctorUser.firstName} ${doctorUser.lastName}${specialtyName ? ` (${specialtyName})` : ''}` : ''
      const scheduleLine = confirmedAppointment?.appointmentDate && confirmedAppointment?.startTime
        ? `\nDate & Time: ${getClinicDateKey(new Date(confirmedAppointment.appointmentDate), 'UTC')} at ${format12HourTime(formatClinicTime(new Date(confirmedAppointment.startTime), timeZone))}`
        : ''
      await notifyWhatsAppReply(
        phone,
        `Payment Confirmed & OP Approved!\nStatus: CONFIRMED (Fee Paid)\n${tokenText}${doctorLine}${scheduleLine}\nPayment Ref / UTR: ${extractedUtr}\nPlease arrive 10 minutes before your slot.`,
      )
      response.status(200).json({
        status: 'utr_confirmed',
        utr: extractedUtr,
        appointmentId: confirmedAppointment?.id ?? null,
      })
      return
    }

    if ((paymentStatusCheckCommands.test(rawBody) || myOpTokenCommands.test(rawBody)) && !isTextInputBookingStep) {
      const statusCheck = await checkWhatsAppPaymentStatusByPhone(prisma, phone)
      if (!statusCheck.found) {
        await notifyWhatsAppReply(
          phone,
          'No active OP booking was found for your number. Send "Hi" to book a new OP appointment.',
        )
        response.status(200).json({ status: 'payment_not_found' })
        return
      }

      const appt = statusCheck.appointment
      const dateStr = getClinicDateKey(new Date(appt.appointmentDate), 'UTC')
      const timeLabel = format12HourTime(formatClinicTime(new Date(appt.startTime), timeZone))
      const doctorName = `${appt.doctor.user.firstName} ${appt.doctor.user.lastName}`
      const tokenText = appt.tokenNumber ? `#${appt.tokenNumber}` : `Hold ${appt.id.slice(0, 8).toUpperCase()}`

      if (statusCheck.paid) {
        await clearSession(prisma, phone)
        const ref = statusCheck.payment?.providerPaymentId || statusCheck.payment?.transactionId || ''
        await notifyWhatsAppReply(
          phone,
          `My OP Token · Verified & Confirmed\nStatus: ${appt.status} · Fee Paid${ref ? ` (Ref: ${ref})` : ''}\nOP Token Number: ${tokenText}\nDoctor: Dr. ${doctorName} (${appt.specialty.name})\nDate & Time: ${dateStr} at ${timeLabel}\nReceipt Link: ${statusCheck.checkoutUrl}`,
        )
        response.status(200).json({
          status: 'payment_verified',
          appointmentId: appt.id,
          tokenNumber: appt.tokenNumber,
        })
        return
      }

      await notifyWhatsAppReply(
        phone,
        statusCheck.upiVpa
          ? `Payment Pending (Not Verified Yet)\nOP ${tokenText} for Dr. ${doctorName} on ${dateStr} at ${timeLabel} is waiting for INR ${formatAmountInr(statusCheck.amountPaise)}.\n1. Pay via Razorpay / UPI: ${statusCheck.checkoutUrl}\n2. UPI ID: ${statusCheck.upiVpa}\n3. Or reply *UTR <12-digit reference>* here after paying.`
          : `Payment Pending (Not Verified Yet)\nOP ${tokenText} for Dr. ${doctorName} on ${dateStr} at ${timeLabel} is waiting for INR ${formatAmountInr(statusCheck.amountPaise)}.\nPay online (PhonePe / Paytm / GPay / Online Banking via Razorpay): ${statusCheck.checkoutUrl}`,
      )
      response.status(200).json({ status: 'payment_pending', appointmentId: appt.id })
      return
    }

    if (helpDeskCommands.test(rawBody)) {
      const result = await triggerHelpDeskHandoff(prisma, {
        phone,
        contactName,
        lastMessage: rawBody,
        botStep: activeSession?.step ?? 'MENU',
      })
      response.status(200).json(result)
      return
    }

    if (greetingCommands.test(rawBody)) {
      if (
        activeSession
        && !['COMPLETED', 'HELP_DESK'].includes(activeSession.step)
        && !activeSession.step.startsWith('RESUME:')
      ) {
        const resumeStep = `RESUME:${activeSession.step}`.slice(0, 40)
        await prisma.whatsAppBookingSession.update({
          where: { phone },
          data: { step: resumeStep },
        })
        const promptText = `Welcome back! You have an unfinished booking${activeSession.patientName ? ` for ${activeSession.patientName}` : ''}. Would you like to continue where you left off?`
        await sendSafeWhatsApp(
          (configuration) => sendWhatsAppInteractiveButtons(
            configuration,
            phone,
            promptText,
            [
              { id: 'session_resume', title: 'Continue Booking' },
              { id: 'session_restart', title: 'Start Fresh' },
              { id: 'help_desk', title: 'Contact Staff' },
            ],
          ),
          { to: phone, body: `${promptText} Reply "Continue" or "Start Fresh".` },
        )
        response.status(200).json({ status: 'session_recovery_prompt' })
        return
      }

      if (activeSession?.step === 'HELP_DESK') {
        const result = await handleSessionStep(prisma, activeSession, rawBody, contactName)
        if (result) {
          response.status(200).json(result)
          return
        }
      }

      await clearSession(prisma, phone)
      await sendGreetingQuickReply(phone, firstName)
      response.status(200).json({ status: 'greeting_sent' })
      return
    }

    if (activeSession) {
      const sessionResult = await handleSessionStep(prisma, activeSession, rawBody, contactName)
      if (sessionResult) {
        response.status(200).json(sessionResult)
        return
      }
    }

    if (emergencyCommands.test(rawBody)) {
      const result = await sendEmergencyDoctorList(prisma, phone)
      response.status(200).json(result)
      return
    }

    if (familyCommands.test(rawBody)) {
      const result = await startFamilyOpFlow(prisma, phone, contactName)
      response.status(200).json(result)
      return
    }

    if (availabilityCommands.test(rawBody)) {
      const result = await sendDoctorList(prisma, phone)
      response.status(200).json(result)
      return
    }

    if (acknowledgmentCommands.test(rawBody)) {
      await notifyWhatsAppReply(
        phone,
        'You\'re welcome! Send "Hi" anytime whenever you want to check OP availability or book an appointment.',
      )
      response.status(200).json({ status: 'acknowledged' })
      return
    }

    const bookingRequest = parseWhatsAppBookingMessage(rawBody, contactName)
    if (!bookingRequest.doctorQuery && !bookingRequest.specialtyQuery) {
      await sendGreetingQuickReply(phone, firstName)
      response.status(200).json({ status: 'greeting_sent' })
      return
    }

    if (!isWithinBookingWindow(bookingRequest.appointmentDate)) {
      await sendSafeWhatsApp(
        (configuration) => sendWhatsAppInteractiveButtons(
          configuration,
          phone,
          'Appointments can only be booked from today through the next 90 days.',
          errorFallbackButtons,
        ),
        { to: phone, body: 'Appointments can only be booked from today through the next 90 days.' },
      )
      response.status(200).json({ status: 'invalid_date' })
      return
    }

    if (!bookingRequest.appointmentTime) {
      const { targetDate, availableDoctors } = await resolveAvailableDoctorsForWindow(
        prisma,
        bookingRequest.appointmentDate,
      )
      const matchedDoctor = findMatchingDoctor(
        availableDoctors,
        bookingRequest.doctorQuery,
        bookingRequest.specialtyQuery,
      )

      if (!matchedDoctor) {
        await sendDoctorList(prisma, phone)
        response.status(200).json({ status: 'doctor_not_found' })
        return
      }

      const result = await sendDoctorSlotsList(prisma, phone, matchedDoctor.doctorId, targetDate)
      response.status(200).json(result)
      return
    }

    const availableDoctors = await findAvailableDoctorsWithSlots(prisma, bookingRequest.appointmentDate)
    const matchedDoctor = findMatchingDoctor(
      availableDoctors,
      bookingRequest.doctorQuery,
      bookingRequest.specialtyQuery,
    )

    if (!matchedDoctor) {
      await sendDoctorList(prisma, phone)
      response.status(200).json({ status: 'doctor_not_found' })
      return
    }

    const result = await finalizeWhatsAppBooking(prisma, {
      senderPhone: phone,
      patientName: bookingRequest.patientName,
      patientMobile: phone,
      doctorId: matchedDoctor.doctorId,
      appointmentDate: bookingRequest.appointmentDate,
      appointmentTime: bookingRequest.appointmentTime,
    })
    response.status(200).json(result)
  })

  return router
}
