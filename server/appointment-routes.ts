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
  requireAuthUser,
} from './auth.js'
import {
  appointmentDateValue,
  generateAvailableSlots,
  isSlotConflict,
  listAvailableSlots,
} from './slots.js'
import { getClinicDateKey, getClinicWeekday } from './time.js'
import { enqueueBookingConfirmation, updateQueueAfterStatusChange } from './queue.js'

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
})
const bookingSchema = z.object({
  specialtyId: z.string().uuid(),
  doctorId: z.string().uuid(),
  appointmentDate: dateSchema,
  startTime: z.string().datetime({ offset: true }),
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

    const doctors = await listAvailableSlots(specialtyId.data, date.data, new Date(), timeZone, prisma)
    response.json({ doctors, timeZone })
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

    const { doctorId, specialtyId, appointmentDate, startTime } = parsed.data
    const requestedStart = new Date(startTime)

    if (!isWithinBookingWindow(appointmentDate)) {
      response.status(400).json({ error: 'Appointments can only be booked from today through the next 90 days.' })
      return
    }

    if (getClinicDateKey(requestedStart, timeZone) !== appointmentDate) {
      response.status(400).json({ error: 'startTime must fall on appointmentDate in the clinic time zone.' })
      return
    }

    try {
      const result = await prisma.$transaction(async (transaction) => {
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
          return { error: 'The selected doctor is not available for this specialty.' as const }
        }

        const schedule = doctor.schedules[0]

        if (!schedule) {
          return { error: 'The doctor does not have a schedule for that day.' as const }
        }

        const dateValue = appointmentDateValue(appointmentDate)
        const bookedAppointments = await transaction.appointment.findMany({
          where: {
            doctorId,
            appointmentDate: dateValue,
            status: { not: AppointmentStatus.CANCELLED },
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
          return { error: 'That appointment slot is no longer available.' as const }
        }

        const previousAppointment = await transaction.appointment.findFirst({
          where: { doctorId, appointmentDate: dateValue },
          orderBy: { tokenNumber: 'desc' },
          select: { tokenNumber: true },
        })
        const appointment = await transaction.appointment.create({
          data: {
            patientId: user.id,
            doctorId,
            specialtyId,
            appointmentDate: dateValue,
            startTime: requestedStart,
            endTime: new Date(selectedSlot.endTime),
            status: AppointmentStatus.CONFIRMED,
            tokenNumber: (previousAppointment?.tokenNumber ?? 0) + 1,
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
            estimatedStartTime: true,
            patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
            doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
            specialty: { select: { id: true, name: true } },
          },
        })
        const notificationQueued = await enqueueBookingConfirmation(transaction, appointment)

        return { appointment, notificationQueued }
      })

      if ('error' in result) {
        response.status(409).json({ error: result.error })
        return
      }

      response.status(201).json({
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
          tokenNumber: true,
          estimatedStartTime: true,
          patient: { select: { id: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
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
          tokenNumber: true,
          estimatedStartTime: true,
          patient: { select: { id: true, firstName: true, lastName: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
        },
      orderBy: [{ appointmentDate: 'asc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
    })

    if (user.role !== UserRole.PATIENT || appointments.length === 0) {
      response.json({ appointments, timeZone })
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

      if (!isAllowedTransition(user.role, appointment.status, nextStatus)) {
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
          estimatedStartTime: true,
          patient: { select: { id: true, firstName: true, lastName: true } },
          doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
          specialty: { select: { id: true, name: true } },
        },
      })

      await updateQueueAfterStatusChange(
        transaction,
        appointment.doctorId,
        appointment.appointmentDate,
        appointment.status,
        nextStatus,
        { endTime: appointment.endTime, tokenNumber: appointment.tokenNumber },
      )

      return { appointment: updated }
    })

    if ('error' in result) {
      if (typeof result.statusCode !== 'number') {
        throw new Error('Status transition failed without an HTTP status code.')
      }

      response.status(result.statusCode).json({ error: result.error })
      return
    }

    response.json({ appointment: result.appointment })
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

    const result = await prisma.$transaction(async (transaction) => {
      const doctor = await transaction.doctorProfile.findUnique({
        where: { userId: user.id },
        select: { id: true },
      })

      if (!doctor) {
        return { error: 'Doctor profile is not configured.' as const, statusCode: 403 }
      }

      const initialAppointment = await transaction.appointment.findUnique({
        where: { id: parsed.data.appointmentId },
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
        where: { id: parsed.data.appointmentId },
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

      if (appointment.status !== AppointmentStatus.IN_CONSULTATION) {
        return { error: 'A visit record can only be saved during a consultation.' as const, statusCode: 409 }
      }

      const existingRecord = await transaction.medicalHistory.findUnique({
        where: { appointmentId: appointment.id },
        select: { id: true },
      })

      if (existingRecord) {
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
      const record = await transaction.medicalHistory.create({
        data: {
          appointmentId: appointment.id,
          doctorId: appointment.doctorId,
          patientId: appointment.patientId,
          symptoms: parsed.data.symptoms,
          diagnosis: parsed.data.diagnosis,
          prescriptions: parsed.data.prescriptions,
          notes: parsed.data.notes,
          followUpDate: parsed.data.followUpDate
            ? appointmentDateValue(parsed.data.followUpDate)
            : null,
        },
        select: {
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
        },
      })
      const updatedAppointment = await transaction.appointment.update({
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
        { endTime: appointment.endTime, tokenNumber: appointment.tokenNumber },
      )

      return {
        record,
        appointment: updatedAppointment,
        returningPatient: Boolean(previousRecord),
      }
    })

    if ('error' in result) {
      if (typeof result.statusCode !== 'number') {
        throw new Error('Visit record request failed without an HTTP status code.')
      }

      response.status(result.statusCode).json({ error: result.error })
      return
    }

    response.status(201).json(result)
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
            patient: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    })
    const rows = [
      ['visit_date', 'patient_name', 'symptoms', 'diagnosis', 'prescriptions', 'notes', 'follow_up_date', 'recorded_at'],
      ...records.map((record) => [
        record.appointment.appointmentDate.toISOString().slice(0, 10),
        `${record.appointment.patient.firstName} ${record.appointment.patient.lastName}`,
        record.symptoms,
        record.diagnosis,
        record.prescriptions ?? '',
        record.notes ?? '',
        record.followUpDate?.toISOString().slice(0, 10) ?? '',
        record.createdAt.toISOString(),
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

    const appointments = await prisma.appointment.findMany({
      where,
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
        estimatedStartTime: true,
        patient: { select: { id: true, firstName: true, lastName: true } },
        doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { id: true, name: true } },
      },
      orderBy: [{ doctorId: 'asc' }, { tokenNumber: 'asc' }],
    })
    const now = new Date()
    const queue = appointments.map((appointment) => ({
      ...appointment,
      waitMinutes: appointment.estimatedStartTime
        ? Math.max(0, Math.ceil((appointment.estimatedStartTime.getTime() - now.getTime()) / 60_000))
        : appointment.status === AppointmentStatus.IN_QUEUE ? 0 : null,
    }))

    response.json({ date, queue, refreshedAt: now.toISOString(), timeZone })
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

  return router
}
