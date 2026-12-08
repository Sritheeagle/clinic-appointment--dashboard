import {
  AppointmentStatus,
  Prisma,
  UserRole,
  type PrismaClient,
} from './generated/prisma/client.js'
import { Router } from 'express'
import { z } from 'zod'
import {
  authenticate,
  authorize,
  requireAuthUser,
} from './auth.js'
import { createConfirmedAppointment } from './booking.js'
import { getClinicUpiPayeeName, getClinicUpiVpa, getRazorpayConfig, initiateAppointmentPayment, isPaymentRequiredBeforeConfirm } from './payments.js'
import {
  appointmentDateValue,
  generateAvailableSlots,
  isSlotConflict,
  listAvailableSlots,
  listSpecialtySlotAvailability,
} from './slots.js'
import { formatClinicTime, getClinicDateKey, getClinicWeekday } from './time.js'
import {
  enqueueBookingConfirmation,
  recalculateQueue,
  updateQueueAfterStatusChange,
} from './queue.js'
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
})
const dependantSchema = z.object({
  fullName: z.string().trim().min(2).max(160),
  age: z.number().int().min(1).max(120).nullable().optional(),
  gender: z.string().trim().min(1).max(30).nullable().optional(),
  relationship: z.string().trim().min(2).max(50),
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
  ],
  [AppointmentStatus.IN_QUEUE]: [AppointmentStatus.IN_CONSULTATION, AppointmentStatus.NO_SHOW],
  [AppointmentStatus.IN_CONSULTATION]: [AppointmentStatus.COMPLETED],
  [AppointmentStatus.COMPLETED]: [],
  [AppointmentStatus.CANCELLED]: [],
  [AppointmentStatus.NO_SHOW]: [],
}
const activeAppointmentStatuses = [
  AppointmentStatus.PENDING,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_QUEUE,
  AppointmentStatus.IN_CONSULTATION,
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

  if (to === AppointmentStatus.IN_QUEUE || to === AppointmentStatus.NO_SHOW) {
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

export function createAppointmentRouter(prisma: PrismaClient) {
  const router = Router()

  router.get('/specialties', async (_request, response) => {
    const specialties = await prisma.specialty.findMany({
      where: { isActive: true },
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

    const availability = await listSpecialtySlotAvailability(
      specialtyId.data,
      date.data,
      new Date(),
      timeZone,
      prisma,
    )
    response.json({ ...availability, timeZone })
  })

  router.get('/dependants', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const dependants = typeof prisma.dependant?.findMany === 'function'
      ? await prisma.dependant.findMany({
        where: { userId: user.id },
        select: { id: true, fullName: true, age: true, gender: true, relationship: true },
        orderBy: { createdAt: 'asc' },
      })
      : []
    response.json({ dependants })
  })

  router.post('/dependants', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const parsed = dependantSchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid family member details.', details: parsed.error.flatten() })
      return
    }

    const dependant = await prisma.dependant.create({
      data: {
        userId: user.id,
        fullName: parsed.data.fullName,
        age: parsed.data.age ?? null,
        gender: parsed.data.gender ?? null,
        relationship: parsed.data.relationship,
      },
      select: { id: true, fullName: true, age: true, gender: true, relationship: true },
    })

    response.status(201).json({ dependant })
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

    const { doctorId, specialtyId, appointmentDate, startTime, patientGender, dependantId } = parsed.data
    const requestedStart = new Date(startTime)

    if (!isWithinBookingWindow(appointmentDate)) {
      response.status(400).json({ error: 'Appointments can only be booked from today through the next 90 days.' })
      return
    }

    if (getClinicDateKey(requestedStart, timeZone) !== appointmentDate) {
      response.status(400).json({ error: 'startTime must fall on appointmentDate in the clinic time zone.' })
      return
    }

    let dependantDetails: { id: string; age: number | null; gender: string | null } | null = null
    if (dependantId) {
      dependantDetails = await prisma.dependant.findFirst({
        where: { id: dependantId, userId: user.id },
        select: { id: true, age: true, gender: true },
      })
      if (!dependantDetails) {
        response.status(404).json({ error: 'Selected family member was not found.' })
        return
      }
    }

    try {
      const requirePaymentBeforeConfirm = isPaymentRequiredBeforeConfirm()
      const result = await createConfirmedAppointment(prisma, {
        patientId: user.id,
        doctorId,
        specialtyId,
        appointmentDate,
        requestedStart,
        timeZone,
        status: requirePaymentBeforeConfirm ? AppointmentStatus.PENDING : AppointmentStatus.CONFIRMED,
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
      const result = await prisma.$transaction(async (transaction) => {
        const existing = await transaction.appointment.findUnique({
          where: { id: appointmentId.data },
          select: {
            id: true,
            patientId: true,
            doctorId: true,
            appointmentDate: true,
            status: true,
            tokenNumber: true,
          },
        })

        if (!existing) {
          return { error: 'Appointment not found.' as const, statusCode: 404 }
        }

        if (existing.patientId !== user.id) {
          return { error: 'You cannot reschedule another patient appointment.' as const, statusCode: 403 }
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

        const sameDoctorAndDate = existing.doctorId === doctorId
          && existing.appointmentDate.toISOString().slice(0, 10) === appointmentDate
        let tokenNumber = existing.tokenNumber
        if (!sameDoctorAndDate) {
          const previousAppointment = await transaction.appointment.findFirst({
            where: { doctorId, appointmentDate: dateValue },
            orderBy: { tokenNumber: 'desc' },
            select: { tokenNumber: true },
          })
          tokenNumber = (previousAppointment?.tokenNumber ?? 0) + 1
        }

        const updated = await transaction.appointment.update({
          where: { id: existing.id },
          data: {
            doctorId,
            specialtyId,
            appointmentDate: dateValue,
            startTime: requestedStart,
            endTime: new Date(selectedSlot.endTime),
            status: AppointmentStatus.CONFIRMED,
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

        const notificationQueued = await enqueueBookingConfirmation(transaction, updated)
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

  router.get('/appointments', authenticate, async (request, response) => {
    const user = requireAuthUser(request)
    const dateQuery = request.query.date
    const parsedDate = dateQuery === undefined ? undefined : dateSchema.safeParse(dateQuery)

    if (parsedDate && !parsedDate.success) {
      response.status(400).json({ error: 'date must use the YYYY-MM-DD format.' })
      return
    }

    const where: Prisma.AppointmentWhereInput = {}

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
          isEmergency: true,
          tokenNumber: true,
          dependantId: true,
          patientGender: true,
          patientAge: true,
          patientMobile: true,
          healthIssue: true,
          vitals: true,
          estimatedStartTime: true,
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

    if (activeEntries.length === 0) {
      response.json({
        appointments: appointments.map((entry) => ({ ...entry, servingTokenNumber: null })),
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
      const key = `${row.doctorId}:${row.appointmentDate.toISOString().slice(0, 10)}`
      if (row.status === AppointmentStatus.IN_CONSULTATION) {
        servingByDoctorDate.set(key, row.tokenNumber)
      } else if (!servingByDoctorDate.has(key)) {
        servingByDoctorDate.set(key, row.tokenNumber)
      }
    }

    response.json({
      appointments: appointments.map((entry) => {
        const key = `${entry.doctor.id}:${entry.appointmentDate.toISOString().slice(0, 10)}`
        return {
          ...entry,
          servingTokenNumber: activeQueueStatuses.includes(entry.status)
            ? (servingByDoctorDate.get(key) ?? null)
            : null,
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

      const updated = await transaction.appointment.update({
        where: { id: appointment.id },
        data: { status: nextStatus },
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
          tokenNumber: true,
          dependantId: true,
          patientMobile: true,
          patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
          dependant: { select: { id: true, fullName: true, relationship: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
        },
        orderBy: [{ isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
      })

      const nextPatient = candidates.find((entry) => entry.isEmergency && entry.status === AppointmentStatus.IN_QUEUE)
        ?? candidates.find((entry) => entry.isEmergency && entry.status === AppointmentStatus.CONFIRMED)
        ?? candidates.find((entry) => entry.status === AppointmentStatus.IN_QUEUE)
        ?? candidates[0]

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
      select: { id: true },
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
      select: { id: true },
    })

    if (!hasAppointment) {
      response.status(404).json({ error: 'Patient history is not available.' })
      return
    }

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
    const where: Prisma.AppointmentWhereInput = {
      appointmentDate: appointmentDateValue(date),
      status: { in: activeAppointmentStatuses },
    }

    if (request.authUser!.role === UserRole.DOCTOR) {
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
      isEmergency: true,
      tokenNumber: true,
      dependantId: true,
      patientGender: true,
      patientAge: true,
      patientMobile: true,
      healthIssue: true,
      vitals: true,
      estimatedStartTime: true,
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
      appointmentDate: { gt: appointmentDateValue(getClinicDateKey(new Date(), timeZone)) },
      status: { in: activeAppointmentStatuses },
      ...(where.doctorId ? { doctorId: where.doctorId } : {}),
    }

    const [todayAppointments, upcomingAppointments] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          ...where,
          status: { in: [...activeAppointmentStatuses, AppointmentStatus.COMPLETED] },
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
    const completedRaw = []
    for (const appointment of todayAppointments) {
      if (appointment.status === AppointmentStatus.COMPLETED) {
        completedRaw.push(appointment)
      } else {
        const { updatedAt: _updatedAt, ...rest } = appointment
        appointments.push(rest)
      }
    }
    appointments.sort(
      (a, b) => Number(Boolean(b.isEmergency)) - Number(Boolean(a.isEmergency))
        || new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
        || a.tokenNumber - b.tokenNumber,
    )
    completedRaw.sort(
      (a, b) => (b.updatedAt?.getTime?.() ?? 0) - (a.updatedAt?.getTime?.() ?? 0) || a.tokenNumber - b.tokenNumber,
    )
    const completedVisits = completedRaw.map(({ updatedAt: _updatedAt, ...rest }) => rest)
    const queue = appointments.map((appointment) => ({
      ...appointment,
      waitMinutes: appointment.estimatedStartTime
        ? Math.max(0, Math.ceil((appointment.estimatedStartTime.getTime() - now.getTime()) / 60_000))
        : appointment.status === AppointmentStatus.IN_QUEUE ? 0 : null,
    }))
    const upcomingQueueBase = upcomingAppointments.map((appointment) => ({
      ...appointment,
      waitMinutes: null,
    }))

    const latestPaymentByAppointmentId = new Map<string, {
      id: string
      transactionId: string | null
      providerPaymentId: string | null
      paymentMethod: string
      status: string
      lastReconciledAt: Date | null
    }>()
    const allQueueIds = [...queue, ...upcomingQueueBase].map((entry) => entry.id)
    if (allQueueIds.length > 0 && typeof prisma.payment?.findMany === 'function') {
      const paymentRows = await prisma.payment.findMany({
        where: { appointmentId: { in: allQueueIds } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          appointmentId: true,
          transactionId: true,
          providerPaymentId: true,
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
            paymentMethod: payRow.paymentMethod,
            status: payRow.status,
            lastReconciledAt: payRow.lastReconciledAt ?? null,
          })
        }
      }
    }

    response.json({
      date,
      queue: queue.map((entry) => ({
        ...entry,
        latestPayment: latestPaymentByAppointmentId.get(entry.id) ?? null,
      })),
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

  router.get('/help-desk', authenticate, authorize(UserRole.ADMIN, UserRole.STAFF), async (_request, response) => {
    const tickets = typeof prisma.helpDeskTicket?.findMany === 'function'
      ? await prisma.helpDeskTicket.findMany({
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        take: 50,
      })
      : []

    response.json({ tickets })
  })

  router.patch('/help-desk/:id/resolve', authenticate, authorize(UserRole.ADMIN, UserRole.STAFF), async (request, response) => {
    const parsedTicketId = z.string().uuid().safeParse(request.params.id)
    if (!parsedTicketId.success) {
      response.status(400).json({ error: 'Invalid help desk ticket id.' })
      return
    }
    const ticketId = parsedTicketId.data
    const ticket = await prisma.helpDeskTicket.findUnique({ where: { id: ticketId } })

    if (!ticket) {
      response.status(404).json({ error: 'Help desk ticket not found.' })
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
