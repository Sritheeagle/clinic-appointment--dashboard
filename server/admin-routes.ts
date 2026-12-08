import bcrypt from 'bcryptjs'
import { AppointmentStatus, PaymentStatus, UserRole, type PrismaClient } from './generated/prisma/client.js'
import { Router } from 'express'
import { z } from 'zod'
import { authenticate, authorize } from './auth.js'
import { verifyPaymentsSchemaAndForeignKeys } from './db-verify.js'
import { recalculateQueue } from './queue.js'
import { getClinicDateKey } from './time.js'

const specialtySchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).optional(),
})
const staffUserSchema = z.object({
  email: z.string().email().max(254).transform((value) => value.trim().toLowerCase()),
  password: z.string().min(12).max(128),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  phone: z.preprocess(
    (value) => {
      if (typeof value !== 'string') return undefined
      const cleaned = value.trim().replace(/[\s()-]+/g, '')
      if (!cleaned) return undefined
      return /^[6-9]\d{9}$/.test(cleaned) ? `+91${cleaned}` : cleaned
    },
    z.string().regex(
      /^\+[1-9]\d{7,14}$/,
      'Phone must use international format with a country code.',
    ).optional(),
  ),
  role: z.enum([UserRole.DOCTOR, UserRole.STAFF]),
  specialtyId: z.string().uuid().optional(),
})
const scheduleSchema = z.object({
  startTime: z.string().regex(/^\d{2}:\d{2}$/).refine(isClockTime),
  endTime: z.string().regex(/^\d{2}:\d{2}$/).refine(isClockTime),
  breakStart: z.string().regex(/^\d{2}:\d{2}$/).refine(isClockTime).nullable(),
  breakEnd: z.string().regex(/^\d{2}:\d{2}$/).refine(isClockTime).nullable(),
  slotDurationMinutes: z.number().int().min(5).max(120),
})
const credentialsSchema = z.object({
  email: z.string().email().max(254).transform((value) => value.trim().toLowerCase()).optional(),
  username: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().min(3).max(50).transform((value) => value.toLowerCase()).nullable().optional(),
  ),
  phone: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().regex(
      /^\+[1-9]\d{7,14}$/,
      'Phone must use international format with a country code.',
    ).nullable().optional(),
  ),
})
const adminPasswordResetSchema = z.object({
  password: z.string()
    .min(12, 'Password must be at least 12 characters.')
    .max(128, 'Password must be 128 characters or fewer.'),
})
const currentQueueStatuses = [
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_QUEUE,
  AppointmentStatus.IN_CONSULTATION,
]
const doctorMetricsStatuses = [
  ...currentQueueStatuses,
  AppointmentStatus.COMPLETED,
]
const activeQueueStatuses: AppointmentStatus[] = [
  AppointmentStatus.PENDING,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_QUEUE,
  AppointmentStatus.IN_CONSULTATION,
]

async function resolveDoctorRecord(prisma: PrismaClient, doctorOrUserId: string) {
  let existing = await prisma.doctorProfile.findUnique({
    where: { id: doctorOrUserId },
    select: { id: true, userId: true },
  })

  if (!existing && typeof prisma.doctorProfile.findFirst === 'function') {
    existing = await prisma.doctorProfile.findFirst({
      where: { userId: doctorOrUserId },
      select: { id: true, userId: true },
    })
  }

  return existing
}

function isClockTime(value: string) {
  const [hour, minute] = value.split(':').map(Number)
  return hour < 24 && minute < 60
}

function timeAsDate(value: string) {
  const [hour, minute] = value.split(':').map(Number)

  if (hour > 23 || minute > 59) {
    throw new RangeError('Time must be a valid 24-hour time.')
  }

  return new Date(Date.UTC(1970, 0, 1, hour, minute))
}

function timeToMinutes(value: string) {
  const [hour, minute] = value.split(':').map(Number)
  return hour * 60 + minute
}

async function getDoctorAvailabilityStats(prisma: PrismaClient) {
  const [totalDoctors, activeDoctors, availableDoctors] = await Promise.all([
    prisma.doctorProfile.count(),
    prisma.doctorProfile.count({
      where: { user: { isActive: true }, specialty: { isActive: true } },
    }),
    prisma.doctorProfile.count({
      where: { isAvailable: true, user: { isActive: true }, specialty: { isActive: true } },
    }),
  ])

  return {
    activeDoctors,
    inactiveDoctors: Math.max(0, totalDoctors - activeDoctors),
    availableDoctors,
    totalDoctors,
  }
}

export function createAdminRouter(prisma: PrismaClient) {
  const router = Router()
  router.use(authenticate, authorize(UserRole.ADMIN))

  router.get('/specialties', async (_request, response) => {
    const specialties = await prisma.specialty.findMany({
      select: { id: true, name: true, description: true, isActive: true },
      orderBy: { name: 'asc' },
    })
    response.json({ specialties })
  })

  router.post('/specialties', async (request, response) => {
    const parsed = specialtySchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid specialty details.', details: parsed.error.flatten() })
      return
    }

    const specialty = await prisma.specialty.create({ data: parsed.data })
    response.status(201).json({ specialty })
  })

  router.patch('/specialties/:id', async (request, response) => {
    const parsed = specialtySchema.partial().extend({ isActive: z.boolean().optional() }).safeParse(request.body)

    if (!z.string().uuid().safeParse(request.params.id).success || !parsed.success || Object.keys(parsed.data).length === 0) {
      response.status(400).json({ error: 'Invalid specialty update.' })
      return
    }

    const specialty = await prisma.specialty.update({
      where: { id: request.params.id },
      data: parsed.data,
    })
    response.json({ specialty })
  })

  router.get('/users', async (request, response) => {
    const role = request.query.role

    if (role !== undefined && role !== UserRole.DOCTOR && role !== UserRole.STAFF) {
      response.status(400).json({ error: 'role must be DOCTOR or STAFF.' })
      return
    }

    const today = new Date(`${getClinicDateKey(new Date(), process.env.CLINIC_TIME_ZONE ?? 'UTC')}T00:00:00.000Z`)
    const [users, queueGroups, upcomingAppointments, openResetRequests] = await Promise.all([
      prisma.user.findMany({
        where: role ? { role: role as UserRole } : { role: { in: [UserRole.DOCTOR, UserRole.STAFF] } },
        select: {
          id: true,
          email: true,
          username: true,
          phone: true,
          firstName: true,
          lastName: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          passwordResetAt: true,
          createdAt: true,
          doctorProfile: {
            select: {
              id: true,
              isAvailable: true,
              averageConsultationMinutes: true,
              schedules: true,
              specialty: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
      }),
      prisma.appointment.groupBy({
        by: ['doctorId', 'status'],
        where: {
          appointmentDate: today,
          status: { in: doctorMetricsStatuses },
        },
        _count: { _all: true },
      }),
      typeof prisma.appointment.findMany === 'function'
        ? prisma.appointment.findMany({
          where: {
            appointmentDate: { gt: today },
            status: { in: activeQueueStatuses },
          },
          select: { doctorId: true },
        })
        : Promise.resolve([]),
      typeof prisma.passwordResetRequest?.findMany === 'function'
        ? prisma.passwordResetRequest.findMany({
          where: { status: 'OPEN' },
          select: {
            id: true,
            userId: true,
            requestedIdentifier: true,
            note: true,
            status: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        })
        : Promise.resolve([]),
    ])
    const queueByDoctor = new Map<string, Partial<Record<AppointmentStatus, number>>>()
    const upcomingByDoctor = new Map<string, number>()
    const resetByUserId = new Map<string, (typeof openResetRequests)[number]>()

    for (const group of queueGroups) {
      const counts = queueByDoctor.get(group.doctorId) ?? {}
      counts[group.status] = group._count._all
      queueByDoctor.set(group.doctorId, counts)
    }

    for (const upcoming of upcomingAppointments) {
      upcomingByDoctor.set(upcoming.doctorId, (upcomingByDoctor.get(upcoming.doctorId) ?? 0) + 1)
    }

    for (const req of openResetRequests) {
      if (!resetByUserId.has(req.userId)) {
        resetByUserId.set(req.userId, req)
      }
    }

    response.json({
      users: users.map((user) => {
        const openResetRequest = resetByUserId.get(user.id) ?? null
        if (!user.doctorProfile) {
          return openResetRequest ? { ...user, openResetRequest } : user
        }

        const counts = queueByDoctor.get(user.doctorProfile.id) ?? {}
        return {
          ...user,
          ...(openResetRequest ? { openResetRequest } : {}),
          doctorProfile: {
            ...user.doctorProfile,
            patientsSeenToday: counts[AppointmentStatus.COMPLETED] ?? 0,
            upcomingOpsCount: upcomingByDoctor.get(user.doctorProfile.id) ?? 0,
            currentQueue: {
              confirmed: counts[AppointmentStatus.CONFIRMED] ?? 0,
              inQueue: counts[AppointmentStatus.IN_QUEUE] ?? 0,
              inConsultation: counts[AppointmentStatus.IN_CONSULTATION] ?? 0,
            },
          },
        }
      }),
    })
  })

  router.post('/users', async (request, response) => {
    const parsed = staffUserSchema.safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Invalid staff account details.', details: parsed.error.flatten() })
      return
    }

    if (parsed.data.role === UserRole.DOCTOR && !parsed.data.specialtyId) {
      response.status(400).json({ error: 'specialtyId is required for doctor accounts.' })
      return
    }

    if (parsed.data.role === UserRole.DOCTOR && !parsed.data.phone) {
      response.status(400).json({ error: 'Phone is required for doctor accounts.' })
      return
    }

    const passwordHash = await bcrypt.hash(parsed.data.password, 10)
    const defaultScheduleDays = [1, 2, 3, 4, 5, 6]
    const defaultStartTime = timeAsDate('09:00')
    const defaultEndTime = timeAsDate('17:00')
    const defaultBreakStart = timeAsDate('12:00')
    const defaultBreakEnd = timeAsDate('13:00')
    const user = await prisma.$transaction(async (transaction) => {
      const created = await transaction.user.create({
        data: {
          email: parsed.data.email,
          passwordHash,
          firstName: parsed.data.firstName,
          lastName: parsed.data.lastName,
          phone: parsed.data.phone,
          role: parsed.data.role,
          doctorProfile: parsed.data.role === UserRole.DOCTOR
            ? {
              create: {
                specialtyId: parsed.data.specialtyId!,
                schedules: {
                  create: defaultScheduleDays.map((dayOfWeek) => ({
                    dayOfWeek,
                    startTime: defaultStartTime,
                    endTime: defaultEndTime,
                    breakStart: defaultBreakStart,
                    breakEnd: defaultBreakEnd,
                    slotDurationMinutes: 15,
                  })),
                },
              },
            }
            : undefined,
        },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          role: true,
          doctorProfile: { select: { id: true, specialtyId: true } },
        },
      })

      return created
    })

    response.status(201).json({ user })
  })

  router.put('/doctors/:doctorId/schedule/:dayOfWeek', async (request, response) => {
    const dayOfWeek = Number(request.params.dayOfWeek)
    const { doctorId } = request.params
    const parsed = scheduleSchema.safeParse(request.body)

    if (
      !z.string().uuid().safeParse(doctorId).success
      || !Number.isInteger(dayOfWeek)
      || dayOfWeek < 0
      || dayOfWeek > 6
      || !parsed.success
    ) {
      response.status(400).json({ error: 'Invalid doctor schedule.' })
      return
    }

    const { startTime, endTime, breakStart, breakEnd, slotDurationMinutes } = parsed.data
    const startMinutes = timeToMinutes(startTime)
    const endMinutes = timeToMinutes(endTime)
    const breakStartMinutes = breakStart ? timeToMinutes(breakStart) : null
    const breakEndMinutes = breakEnd ? timeToMinutes(breakEnd) : null

    if (
      startMinutes >= endMinutes
      || (breakStartMinutes !== null && breakEndMinutes !== null
        && (breakStartMinutes < startMinutes || breakEndMinutes > endMinutes || breakStartMinutes >= breakEndMinutes))
      || ((breakStartMinutes === null) !== (breakEndMinutes === null))
    ) {
      response.status(400).json({ error: 'Schedule times and break must form valid ranges within working hours.' })
      return
    }

    const schedule = await prisma.doctorSchedule.upsert({
      where: { doctorId_dayOfWeek: { doctorId, dayOfWeek } },
      create: {
        doctorId,
        dayOfWeek,
        startTime: timeAsDate(startTime),
        endTime: timeAsDate(endTime),
        breakStart: breakStart ? timeAsDate(breakStart) : null,
        breakEnd: breakEnd ? timeAsDate(breakEnd) : null,
        slotDurationMinutes,
      },
      update: {
        startTime: timeAsDate(startTime),
        endTime: timeAsDate(endTime),
        breakStart: breakStart ? timeAsDate(breakStart) : null,
        breakEnd: breakEnd ? timeAsDate(breakEnd) : null,
        slotDurationMinutes,
      },
    })
    response.json({ schedule })
  })

  router.patch('/doctors/:doctorId/availability', async (request, response) => {
    const { doctorId } = request.params
    const parsed = z.object({ isAvailable: z.boolean() }).safeParse(request.body)

    if (!z.string().uuid().safeParse(doctorId).success || !parsed.success) {
      response.status(400).json({ error: 'Invalid doctor availability update.' })
      return
    }

    const doctor = await prisma.doctorProfile.update({
      where: { id: doctorId },
      data: { isAvailable: parsed.data.isAvailable },
      select: { id: true, isAvailable: true },
    })
    response.json({ doctor })
  })

  router.patch('/doctors/:doctorId/average-consultation', async (request, response) => {
    const { doctorId } = request.params
    const parsed = z.object({
      averageConsultationMinutes: z.number().int().min(5).max(240),
    }).safeParse(request.body)

    if (!z.string().uuid().safeParse(doctorId).success || !parsed.success) {
      response.status(400).json({ error: 'averageConsultationMinutes must be between 5 and 240.' })
      return
    }

    const doctor = await prisma.doctorProfile.update({
      where: { id: doctorId },
      data: { averageConsultationMinutes: parsed.data.averageConsultationMinutes },
      select: { id: true, averageConsultationMinutes: true },
    })
    response.json({ doctor })
  })

  router.patch('/doctors/:doctorId/status', async (request, response) => {
    const { doctorId } = request.params
    const parsed = z.object({ isActive: z.boolean() }).safeParse(request.body)

    if (!z.string().uuid().safeParse(doctorId).success || !parsed.success) {
      response.status(400).json({ error: 'Invalid doctor status update.' })
      return
    }

    const existing = await resolveDoctorRecord(prisma, doctorId)

    if (!existing) {
      response.status(404).json({ error: 'Doctor not found.' })
      return
    }

    const updatedUser = await prisma.user.update({
      where: { id: existing.userId },
      data: { isActive: parsed.data.isActive },
      select: { id: true, isActive: true },
    })

    response.status(200).json({
      doctor: {
        id: existing.id,
        userId: updatedUser.id,
        isActive: updatedUser.isActive,
      },
    })
  })

  router.delete('/doctors/:doctorId', async (request, response) => {
    const { doctorId } = request.params
    const force = request.query.force === 'true'

    if (!z.string().uuid().safeParse(doctorId).success) {
      response.status(400).json({ error: 'Invalid doctor id.' })
      return
    }

    const existing = await resolveDoctorRecord(prisma, doctorId)

    if (!existing) {
      response.status(404).json({ error: 'Doctor not found.' })
      return
    }

    if (force && typeof prisma.$transaction === 'function') {
      await prisma.$transaction(async (transaction) => {
        await transaction.medicalHistory.deleteMany({ where: { doctorId: existing.id } })
        await transaction.appointment.deleteMany({ where: { doctorId: existing.id } })
        await transaction.user.delete({ where: { id: existing.userId } })
      })
      response.status(200).json({ deleted: true, forced: true, id: existing.id })
      return
    }

    const [appointmentCount, recordCount] = await Promise.all([
      prisma.appointment.count({ where: { doctorId: existing.id } }),
      prisma.medicalHistory.count({ where: { doctorId: existing.id } }),
    ])

    if (appointmentCount > 0 || recordCount > 0) {
      response.status(409).json({
        error: 'Cannot delete a doctor with existing appointments or medical records. Deactivate the doctor instead.',
      })
      return
    }

    await prisma.user.delete({ where: { id: existing.userId } })
    response.status(200).json({ deleted: true, id: existing.id })
  })

  router.delete('/appointments/:appointmentId', async (request, response) => {
    const { appointmentId } = request.params

    if (!z.string().uuid().safeParse(appointmentId).success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }

    const existing = await prisma.appointment.findUnique({
      where: { id: appointmentId },
      select: {
        id: true,
        doctorId: true,
        appointmentDate: true,
        status: true,
      },
    })

    if (!existing) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }

    await prisma.$transaction(async (transaction) => {
      if (typeof transaction.medicalHistory?.deleteMany === 'function') {
        await transaction.medicalHistory.deleteMany({ where: { appointmentId } })
      }
      if (typeof transaction.notificationOutbox?.deleteMany === 'function') {
        await transaction.notificationOutbox.deleteMany({ where: { appointmentId } })
      }
      if (typeof transaction.payment?.deleteMany === 'function') {
        await transaction.payment.deleteMany({ where: { appointmentId } })
      }
      await transaction.appointment.delete({ where: { id: appointmentId } })

      if (
        (existing.status === AppointmentStatus.PENDING
          || existing.status === AppointmentStatus.CONFIRMED
          || existing.status === AppointmentStatus.IN_QUEUE
          || existing.status === AppointmentStatus.IN_CONSULTATION)
        && typeof transaction.doctorProfile?.findUnique === 'function'
      ) {
        await recalculateQueue(transaction, existing.doctorId, existing.appointmentDate).catch(() => undefined)
      }
    })

    response.status(200).json({ deleted: true, id: existing.id })
  })

  router.post('/demo-cleanup', async (request, response) => {
    const bodySchema = z.object({
      includeWhatsAppPatients: z.boolean().optional(),
      wipeAllNonAdmin: z.boolean().optional(),
    }).optional()
    const parsedBody = bodySchema.safeParse(request.body)
    const includeWhatsAppPatients = parsedBody.success ? Boolean(parsedBody.data?.includeWhatsAppPatients) : false
    const wipeAllNonAdmin = parsedBody.success ? Boolean(parsedBody.data?.wipeAllNonAdmin) : false

    const demoUsers = await prisma.user.findMany({
      where: wipeAllNonAdmin
        ? { role: { not: UserRole.ADMIN } }
        : {
          role: { in: [UserRole.DOCTOR, UserRole.PATIENT, UserRole.STAFF] },
          OR: [
            { email: { endsWith: '.invalid' } },
            { email: { endsWith: '@carepoint.example' } },
            { email: { endsWith: '@example.com' } },
            { email: 'doctor.wa.verify@carepoint.local' },
            { email: { startsWith: 'race.patient.' } },
            { email: { startsWith: 'whatsapp.1555' } },
            { firstName: 'WhatsApp', lastName: 'Test', role: UserRole.PATIENT },
            { email: { contains: 'mxcntnl6' } },
            { email: { contains: 'mxcprnji' } },
            ...(includeWhatsAppPatients ? [{ email: { endsWith: '@patients.carepoint.local' } }] : []),
          ],
        },
      select: {
        id: true,
        phone: true,
        role: true,
        doctorProfile: { select: { id: true } },
      },
    })

    const demoUserIds = demoUsers.map((entry) => entry.id)
    const demoPhones = demoUsers
      .map((entry) => entry.phone)
      .filter((phone): phone is string => Boolean(phone))
    const demoDoctorIds = demoUsers
      .map((entry) => entry.doctorProfile?.id)
      .filter((id): id is string => Boolean(id))

    const summary = await prisma.$transaction(async (transaction) => {
      let deletedHistoryCount = 0
      let deletedAppointmentCount = 0
      let deletedUsersCount = 0
      let deletedSessionsCount = 0

      if (demoUserIds.length > 0 || demoDoctorIds.length > 0) {
        const appointmentWhere = {
          OR: [
            ...(demoUserIds.length > 0 ? [{ patientId: { in: demoUserIds } }] : []),
            ...(demoDoctorIds.length > 0 ? [{ doctorId: { in: demoDoctorIds } }] : []),
          ],
        }
        const historyResult = await transaction.medicalHistory.deleteMany({
          where: {
            OR: [
              ...(demoUserIds.length > 0 ? [{ patientId: { in: demoUserIds } }] : []),
              ...(demoDoctorIds.length > 0 ? [{ doctorId: { in: demoDoctorIds } }] : []),
            ],
          },
        })
        deletedHistoryCount = historyResult.count

        const apptResult = await transaction.appointment.deleteMany({ where: appointmentWhere })
        deletedAppointmentCount = apptResult.count

        const userResult = await transaction.user.deleteMany({ where: { id: { in: demoUserIds } } })
        deletedUsersCount = userResult.count
      }

      if (typeof transaction.whatsAppBookingSession?.deleteMany === 'function') {
        if (includeWhatsAppPatients || wipeAllNonAdmin) {
          const sessionResult = await transaction.whatsAppBookingSession.deleteMany({})
          deletedSessionsCount = sessionResult.count
        } else if (demoPhones.length > 0) {
          const sessionResult = await transaction.whatsAppBookingSession.deleteMany({
            where: { phone: { in: demoPhones } },
          })
          deletedSessionsCount = sessionResult.count
        }
      }

      const deletedSpecialties = await transaction.specialty.deleteMany({
        where: {
          name: { notIn: ['Ophthalmology', 'Dermatology', 'Dentistry', 'Orthopedics'] },
          doctors: { none: {} },
          appointments: { none: {} },
        },
      })

      let expiredCancelledPaymentsCount = 0
      if (typeof transaction.payment?.updateMany === 'function') {
        const expiredCancelled = await transaction.payment.updateMany({
          where: {
            status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] },
            appointment: { status: { in: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] } },
          },
          data: {
            status: PaymentStatus.EXPIRED,
            failureReason: 'Appointment cancelled or expired',
          },
        }).catch(() => ({ count: 0 }))
        expiredCancelledPaymentsCount = expiredCancelled.count
      }

      let clearedLegacyUpiCount = 0
      if (typeof transaction.payment?.updateMany === 'function') {
        const clearedUpi = await transaction.payment.updateMany({
          where: {
            upiIntentUrl: { not: null },
          },
          data: {
            upiIntentUrl: null,
          },
        }).catch(() => ({ count: 0 }))
        clearedLegacyUpiCount = clearedUpi.count
      }

      return {
        deletedUsersCount,
        deletedAppointmentCount,
        deletedHistoryCount,
        deletedSessionsCount,
        deletedSpecialtiesCount: deletedSpecialties.count,
        expiredCancelledPaymentsCount,
        clearedLegacyUpiCount,
      }
    })

    response.status(200).json({ cleaned: true, ...summary })
  })

  router.get('/payments/audit', async (_request, response) => {
    const schemaReport = await verifyPaymentsSchemaAndForeignKeys(prisma)

    const migrations = typeof prisma.$queryRaw === 'function'
      ? await prisma.$queryRaw<Array<{ migration_name?: string; finished_at?: Date | null }>>`
        SELECT migration_name, finished_at
        FROM "_prisma_migrations"
        WHERE rolled_back_at IS NULL
        ORDER BY finished_at DESC NULLS LAST, started_at DESC
        LIMIT 25
      `.catch(() => [])
      : []

    const [payments, appointments, demoUsersCount] = await Promise.all([
      typeof prisma.payment?.findMany === 'function'
        ? prisma.payment.findMany({
          take: 50,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            appointmentId: true,
            transactionId: true,
            provider: true,
            paymentMethod: true,
            providerOrderId: true,
            providerPaymentId: true,
            amountPaise: true,
            status: true,
            verifiedSource: true,
            paidAt: true,
            whatsappReceiptSentAt: true,
            upiIntentUrl: true,
            failureReason: true,
            createdAt: true,
            appointment: {
              select: {
                id: true,
                tokenNumber: true,
                status: true,
                paymentStatus: true,
                appointmentDate: true,
                isEmergency: true,
                patient: { select: { firstName: true, lastName: true, email: true } },
                notifications: {
                  select: { type: true, status: true, sentAt: true, lastError: true },
                },
              },
            },
          },
        })
        : Promise.resolve([]),
      typeof prisma.appointment?.findMany === 'function'
        ? prisma.appointment.findMany({
          select: { id: true, status: true, paymentStatus: true },
        })
        : Promise.resolve([]),
      typeof prisma.user?.count === 'function'
        ? prisma.user.count({
          where: {
            role: { in: [UserRole.DOCTOR, UserRole.PATIENT, UserRole.STAFF] },
            OR: [
              { email: { endsWith: '.invalid' } },
              { email: { endsWith: '@carepoint.example' } },
              { email: { endsWith: '@example.com' } },
              { email: { startsWith: 'race.patient.' } },
              { email: { startsWith: 'whatsapp.1555' } },
              { firstName: 'WhatsApp', lastName: 'Test', role: UserRole.PATIENT },
            ],
          },
        }).catch(() => 0)
        : Promise.resolve(0),
    ])

    const paymentCountsByStatus: Record<string, number> = {}
    const paymentCountsByProvider: Record<string, number> = {}
    const capturedByAppointment = new Map<string, number>()

    for (const row of payments) {
      paymentCountsByStatus[row.status] = (paymentCountsByStatus[row.status] ?? 0) + 1
      paymentCountsByProvider[row.provider] = (paymentCountsByProvider[row.provider] ?? 0) + 1
      if (row.status === PaymentStatus.CAPTURED) {
        capturedByAppointment.set(row.appointmentId, (capturedByAppointment.get(row.appointmentId) ?? 0) + 1)
      }
    }

    const syncMismatches = payments.filter((row) => (
      row.status === PaymentStatus.CAPTURED
      && (row.appointment?.paymentStatus !== PaymentStatus.CAPTURED || row.appointment?.status === AppointmentStatus.PENDING)
    )).length
    const duplicateCapturedCount = Array.from(capturedByAppointment.values()).filter((count) => count > 1).length
    const legacyUpiIntentCount = payments.filter((row) => Boolean(row.upiIntentUrl)).length

    response.json({
      schema: schemaReport,
      appliedMigrations: migrations.map((entry) => ({
        name: entry.migration_name ?? 'unknown',
        finishedAt: entry.finished_at ?? null,
      })),
      demoUsersRemaining: demoUsersCount,
      totals: {
        inspectedPayments: payments.length,
        totalAppointments: appointments.length,
        paymentCountsByStatus,
        paymentCountsByProvider,
        syncMismatches,
        duplicateCapturedCount,
        legacyUpiIntentCount,
      },
      recentPayments: payments.slice(0, 20).map((row) => ({
        id: row.id,
        appointmentId: row.appointmentId,
        tokenNumber: row.appointment?.tokenNumber ?? null,
        patientFirstName: row.appointment?.patient?.firstName ?? null,
        isDemoPatient: Boolean(row.appointment?.patient?.email?.endsWith('@example.com')),
        appointmentStatus: row.appointment?.status ?? null,
        appointmentPaymentStatus: row.appointment?.paymentStatus ?? null,
        paymentStatus: row.status,
        provider: row.provider,
        paymentMethod: row.paymentMethod,
        verifiedSource: row.verifiedSource ?? null,
        amountPaise: row.amountPaise,
        hasOrderId: Boolean(row.providerOrderId),
        hasPaymentId: Boolean(row.providerPaymentId),
        paidAt: row.paidAt ?? null,
        whatsappReceiptSentAt: row.whatsappReceiptSentAt ?? null,
        bookingConfirmationOutbox: row.appointment?.notifications
          ?.filter((n) => n.type === 'BOOKING_CONFIRMATION')
          ?.map((n) => ({ status: n.status, sentAt: n.sentAt, lastError: n.lastError })) ?? [],
        createdAt: row.createdAt,
      })),
    })
  })

  router.get('/password-reset-requests', async (_request, response) => {
    if (typeof prisma.passwordResetRequest?.findMany !== 'function') {
      response.json({ requests: [] })
      return
    }

    const requests = await prisma.passwordResetRequest.findMany({
      select: {
        id: true,
        userId: true,
        requestedIdentifier: true,
        note: true,
        status: true,
        createdAt: true,
        resolvedAt: true,
        user: {
          select: {
            id: true,
            email: true,
            username: true,
            firstName: true,
            lastName: true,
            role: true,
            isActive: true,
            lastLoginAt: true,
            passwordResetAt: true,
            doctorProfile: {
              select: {
                id: true,
                specialty: { select: { name: true } },
              },
            },
          },
        },
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 50,
    })

    response.json({ requests })
  })

  router.patch('/doctors/:doctorId/credentials', async (request, response) => {
    const { doctorId } = request.params
    const parsed = credentialsSchema.safeParse(request.body)

    if (!z.string().uuid().safeParse(doctorId).success || !parsed.success || Object.keys(parsed.data).length === 0) {
      response.status(400).json({ error: 'Provide a valid email, username, or phone update.' })
      return
    }

    const existing = await resolveDoctorRecord(prisma, doctorId)
    if (!existing) {
      response.status(404).json({ error: 'Doctor not found.' })
      return
    }

    const updatedUser = await prisma.user.update({
      where: { id: existing.userId },
      data: parsed.data,
      select: {
        id: true,
        email: true,
        username: true,
        phone: true,
        isActive: true,
        lastLoginAt: true,
        passwordResetAt: true,
      },
    })

    response.json({
      doctor: {
        ...updatedUser,
        id: existing.id,
        userId: updatedUser.id,
      },
    })
  })

  router.patch('/doctors/:doctorId/password', async (request, response) => {
    const { doctorId } = request.params
    const parsed = adminPasswordResetSchema.safeParse(request.body)

    if (!z.string().uuid().safeParse(doctorId).success || !parsed.success) {
      response.status(400).json({
        error: parsed.success ? 'Invalid doctor id.' : parsed.error.issues.map(({ message }) => message).join(' '),
      })
      return
    }

    const existing = await resolveDoctorRecord(prisma, doctorId)
    if (!existing) {
      response.status(404).json({ error: 'Doctor not found.' })
      return
    }

    const now = new Date()
    const passwordHash = await bcrypt.hash(parsed.data.password, 10)
    await prisma.user.update({
      where: { id: existing.userId },
      data: { passwordHash, passwordResetAt: now },
      select: { id: true, passwordResetAt: true },
    })

    if (typeof prisma.passwordResetRequest?.updateMany === 'function') {
      await prisma.passwordResetRequest.updateMany({
        where: { userId: existing.userId, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolvedAt: now,
          resolvedByUserId: request.authUser!.id,
        },
      })
    }

    response.json({
      reset: true,
      doctorId: existing.id,
      userId: existing.userId,
      passwordResetAt: now.toISOString(),
    })
  })

  router.patch('/password-reset-requests/:id/dismiss', async (request, response) => {
    const { id } = request.params

    if (!z.string().uuid().safeParse(id).success) {
      response.status(400).json({ error: 'Invalid request id.' })
      return
    }

    if (typeof prisma.passwordResetRequest?.update !== 'function') {
      response.status(404).json({ error: 'Password reset tracking is unavailable.' })
      return
    }

    const resolved = await prisma.passwordResetRequest.update({
      where: { id },
      data: {
        status: 'RESOLVED',
        resolvedAt: new Date(),
        resolvedByUserId: request.authUser!.id,
      },
      select: { id: true, status: true, resolvedAt: true },
    })

    response.json({ request: resolved })
  })

  router.get('/doctors/stats', async (_request, response) => {
    const stats = await getDoctorAvailabilityStats(prisma)
    response.json(stats)
  })

  router.get('/analytics', async (_request, response) => {
    const clinicDate = getClinicDateKey(new Date(), process.env.CLINIC_TIME_ZONE ?? 'UTC')
    const today = new Date(`${clinicDate}T00:00:00.000Z`)
    const [
      activeSpecialties,
      doctorStats,
      appointmentCounts,
      completedToday,
      upcomingOpsCount,
      openPasswordResetRequests,
      emergencyToday,
      openHelpDeskTickets,
    ] = await Promise.all([
      prisma.specialty.count({ where: { isActive: true } }),
      getDoctorAvailabilityStats(prisma),
      prisma.appointment.groupBy({
        by: ['status'],
        where: {
          appointmentDate: today,
          status: { in: activeQueueStatuses },
        },
        _count: { _all: true },
      }),
      typeof prisma.appointment.count === 'function'
        ? prisma.appointment.count({
          where: {
            appointmentDate: today,
            status: AppointmentStatus.COMPLETED,
          },
        })
        : Promise.resolve(0),
      typeof prisma.appointment.count === 'function'
        ? prisma.appointment.count({
          where: {
            appointmentDate: { gt: today },
            status: { in: activeQueueStatuses },
          },
        })
        : Promise.resolve(0),
      typeof prisma.passwordResetRequest?.count === 'function'
        ? prisma.passwordResetRequest.count({ where: { status: 'OPEN' } })
        : Promise.resolve(0),
      typeof prisma.appointment.count === 'function'
        ? prisma.appointment.count({
          where: {
            appointmentDate: today,
            isEmergency: true,
            status: { in: activeQueueStatuses },
          },
        })
        : Promise.resolve(0),
      typeof prisma.helpDeskTicket?.count === 'function'
        ? prisma.helpDeskTicket.count({ where: { status: 'OPEN' } })
        : Promise.resolve(0),
    ])

    const activeAppointmentsToday = appointmentCounts.reduce((sum, entry) => sum + entry._count._all, 0)

    response.json({
      activeSpecialties,
      ...doctorStats,
      completedToday,
      upcomingOpsCount,
      activeQueueTotal: activeAppointmentsToday + upcomingOpsCount,
      totalOpsToday: activeAppointmentsToday + completedToday,
      openPasswordResetRequests,
      emergencyToday,
      openHelpDeskTickets,
      appointmentsToday: Object.fromEntries(
        Object.values(AppointmentStatus).map((status) => [
          status,
          activeQueueStatuses.includes(status)
            ? (appointmentCounts.find((entry) => entry.status === status)?._count._all ?? 0)
            : 0,
        ]),
      ),
    })
  })

  return router
}
