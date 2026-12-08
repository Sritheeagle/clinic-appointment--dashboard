import bcrypt from 'bcryptjs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { AppointmentStatus, UserRole, type PrismaClient } from './generated/prisma/client.js'
import { z } from 'zod'
import { createConfirmedAppointment } from './booking.js'
import {
  getMetaConfiguration,
  getMetaVerifyToken,
  sendWhatsAppInteractiveButtons,
  sendWhatsAppInteractiveList,
  sendWhatsAppTextMessage,
} from './notifications/meta-whatsapp.js'
import { isSlotConflict, listAvailableSlots } from './slots.js'
import { formatClinicTime, getClinicDateKey } from './time.js'

const timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC'
const maximumBookingDays = 90
const resetCommands = /^(hi|hello|hey|start|menu|cancel|reset|book|op)$/i
const availabilityCommands = /^(yes|op availability|availability)$/i
const acknowledgmentCommands = /^(?:ok(?:ay)?\s+)?(?:thank\s*you(?:\s+(?:so|very)\s+much)?|thanks(?:\s+(?:a\s+lot|so\s+much|very\s+much))?|thx|ty|tq|ok|okay|k|noted|got\s*it|done|great|good|nice|awesome|fine|alright|bye|goodbye|welcome|🙏+|👍+|👌+)[!.\s]*$/i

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
  }: {
    phone: string
    doctorId: string
    appointmentDate: string
    appointmentTime: string
    patientName: string
    patientGender: string | null
    patientAge: number | null
    patientMobile: string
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
  if (!configuration) return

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
  await sendSafeWhatsApp((configuration) => sendWhatsAppTextMessage(configuration, to, message))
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

async function sendGreetingQuickReply(to: string, firstName: string) {
  const greetingText = `Hi ${firstName}! Welcome to Carepoint Clinic. Tap below to check OP Availability and book an appointment.`
  await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
    configuration,
    to,
    greetingText,
    [
      { id: 'op_availability', title: 'OP Availability' },
      { id: 'op_yes', title: 'Yes' },
    ],
  ))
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
  const { targetDate, availableDoctors } = await resolveAvailableDoctorsForWindow(prisma, todayKey, now)

  if (availableDoctors.length === 0) {
    await notifyWhatsAppReply(
      to,
      'No doctors have open OP slots in the next 7 days. Please check back later.',
    )
    return { status: 'no_doctors_available' as const }
  }

  const rows = availableDoctors.slice(0, 10).map((doctor) => ({
    id: `doc:${doctor.doctorId}:${targetDate}`,
    title: `Dr. ${doctor.doctorName}`.slice(0, 24),
    description: `${doctor.specialtyName} · ${doctor.availableSlots.length} slot${doctor.availableSlots.length === 1 ? '' : 's'} on ${targetDate}`.slice(0, 72),
  }))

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
      'That doctor is currently unavailable. Tap below to pick another doctor.',
      [{ id: 'op_availability', title: 'OP Availability' }],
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
      `Dr. ${doctor.user.firstName} ${doctor.user.lastName} has no open slots left on ${appointmentDate}. Tap below to choose another doctor.`,
      [{ id: 'op_availability', title: 'OP Availability' }],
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
      [{ id: 'op_availability', title: 'OP Availability' }],
    ))
    return { status: 'slot_unavailable' as const }
  }

  await prisma.whatsAppBookingSession.upsert({
    where: { phone },
    create: {
      phone,
      step: 'AWAITING_NAME',
      doctorId,
      appointmentDate,
      appointmentTime,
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

  if (existingByMobile && !isPlaceholderRecord && !namesMatch(patientName, existingByMobile.firstName, existingByMobile.lastName)) {
    const storedName = `${existingByMobile.firstName} ${existingByMobile.lastName}`.trim()
    await clearSession(prisma, senderPhone)
    await sendSafeWhatsApp((configuration) => sendWhatsAppInteractiveButtons(
      configuration,
      senderPhone,
      `Mismatch Alert: The name "${patientName}" does not match our clinic record for ${patientMobile} (${storedName}). Please check your details and try again.`,
      [{ id: 'op_availability', title: 'OP Availability' }],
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
      [{ id: 'op_availability', title: 'OP Availability' }],
    ))
    return { status: 'slot_unavailable' as const }
  }

  try {
    let patient = existingByMobile
    const isVerifiedSenderMatch = patientMobile === senderPhone || Boolean(existingByMobile)
    const bookingStatus = isVerifiedSenderMatch
      ? AppointmentStatus.CONFIRMED
      : AppointmentStatus.PENDING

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
      requestedStart: new Date(matchedSlot.startTime),
      timeZone,
      status: bookingStatus,
      patientGender,
      patientAge,
      patientMobile,
      healthIssue,
    })

    if ('error' in result && result.error) {
      await clearSession(prisma, senderPhone)
      await notifyWhatsAppReply(senderPhone, result.error)
      return { status: 'conflict' as const, error: result.error }
    }

    const confirmedTime = formatClinicTime(result.appointment.startTime, timeZone)
    const doctorDisplayName = `${result.appointment.doctor.user.firstName} ${result.appointment.doctor.user.lastName}`
    const detailParts = [patientGender, patientAge ? `Age ${patientAge}` : null].filter(Boolean)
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
    })

    if (bookingStatus === AppointmentStatus.PENDING) {
      await notifyWhatsAppReply(
        senderPhone,
        `Status: PENDING VERIFICATION\nYour booking for ${patientName}${ageLabel} with Dr. ${doctorDisplayName} on ${appointmentDate} at ${format12HourTime(confirmedTime)} is saved (Ref Token #${result.appointment.tokenNumber}). Clinic verification is in progress for ${patientMobile}.`,
      )

      return {
        status: 'pending' as const,
        bookingStatus: AppointmentStatus.PENDING,
        appointmentId: result.appointment.id,
        tokenNumber: result.appointment.tokenNumber,
        notificationQueued: result.notificationQueued,
      }
    }

    await notifyWhatsAppReply(
      senderPhone,
      `Status: CONFIRMED\nPatient: ${patientName}${ageLabel}\nDoctor: Dr. ${doctorDisplayName} (${result.appointment.specialty.name})\nDate & Time: ${appointmentDate} at ${format12HourTime(confirmedTime)}\nOP Token Number: #${result.appointment.tokenNumber}${healthIssue ? `\nHealth Issue: ${healthIssue}` : ''}`,
    )

    return {
      status: 'booked' as const,
      bookingStatus: AppointmentStatus.CONFIRMED,
      appointmentId: result.appointment.id,
      tokenNumber: result.appointment.tokenNumber,
      notificationQueued: result.notificationQueued,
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

async function handleSessionStep(
  prisma: PrismaClient,
  session: {
    phone: string
    step: string
    doctorId: string
    appointmentDate: string
    appointmentTime: string
    patientName: string | null
    patientGender?: string | null
    patientAge: number | null
    patientMobile: string | null
  },
  text: string,
) {
  const input = text.trim()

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

    await prisma.whatsAppBookingSession.update({
      where: { phone: session.phone },
      data: { step: 'AWAITING_HEALTH_ISSUE', patientMobile: normalized },
    })
    await notifyWhatsAppReply(session.phone, 'Step 5/5: Briefly describe the patient\'s health issue or symptoms.')
    return { status: 'collecting_health_issue' as const }
  }

  if (session.step === 'AWAITING_HEALTH_ISSUE') {
    if (input.length < 2 || input.length > 1000) {
      await notifyWhatsAppReply(session.phone, 'Please enter a brief description of the health issue (at least 2 characters).')
      return { status: 'collecting_health_issue' as const }
    }

    return finalizeWhatsAppBooking(prisma, {
      senderPhone: session.phone,
      patientName: session.patientName ?? 'WhatsApp Patient',
      patientGender: session.patientGender ?? null,
      patientAge: session.patientAge,
      patientMobile: session.patientMobile ?? session.phone,
      healthIssue: input,
      doctorId: session.doctorId,
      appointmentDate: session.appointmentDate,
      appointmentTime: session.appointmentTime,
    })
  }

  if (session.step === 'COMPLETED') {
    if (availabilityCommands.test(input)) {
      await clearSession(prisma, session.phone)
      return null
    }

    const parsedDirect = parseWhatsAppBookingMessage(input, session.patientName ?? 'WhatsApp Patient')
    if ((parsedDirect.doctorQuery || parsedDirect.specialtyQuery) && parsedDirect.appointmentTime) {
      await clearSession(prisma, session.phone)
      return null
    }

    await notifyWhatsAppReply(
      session.phone,
      `You're welcome! Your Carepoint OP appointment on ${session.appointmentDate} at ${format12HourTime(session.appointmentTime)} is saved. Send "Hi" anytime if you need to book another visit.`,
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
        if (
          normalizedButton.startsWith('gender_')
          || ['male', 'female', 'other'].includes(normalizedTitle)
        ) {
          if (prisma.whatsAppBookingSession) {
            const activeSession = await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
            if (activeSession?.step === 'AWAITING_GENDER') {
              const sessionResult = await handleSessionStep(
                prisma,
                activeSession,
                buttonReply.title || buttonReply.id,
              )
              if (sessionResult) {
                response.status(200).json(sessionResult)
                return
              }
            }
          }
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
        if (listReply.id.startsWith('doc:')) {
          const [, doctorId, appointmentDate] = listReply.id.split(':')
          if (doctorId && appointmentDate) {
            await clearSession(prisma, phone)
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

    // 2. Handle Text Messages: Greeting/Reset -> Active Intake Session -> Direct Booking Fallback
    const rawBody = inboundMessage.text?.body?.trim() ?? ''

    if (resetCommands.test(rawBody)) {
      await clearSession(prisma, phone)
      await sendGreetingQuickReply(phone, firstName)
      response.status(200).json({ status: 'greeting_sent' })
      return
    }

    if (prisma.whatsAppBookingSession) {
      const activeSession = await prisma.whatsAppBookingSession.findUnique({ where: { phone } })
      if (activeSession) {
        const sessionResult = await handleSessionStep(prisma, activeSession, rawBody)
        if (sessionResult) {
          response.status(200).json(sessionResult)
          return
        }
      }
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
      await notifyWhatsAppReply(phone, 'Appointments can only be booked from today through the next 90 days.')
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
