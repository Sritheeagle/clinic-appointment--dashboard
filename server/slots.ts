import { AppointmentStatus, Prisma, type PrismaClient } from './generated/prisma/client.js'
import { prisma } from './db.js'
import {
  formatClinicTime,
  formatDatabaseTime,
  getClinicDateKey,
  getClinicWeekday,
  localTimeToUtc,
} from './time.js'

type SlotSchedule = {
  startTime: Date
  endTime: Date
  breakStart: Date | null
  breakEnd: Date | null
  slotDurationMinutes: number
}

type BookedInterval = {
  startTime: Date
  endTime: Date
}

export type AvailableSlot = {
  startTime: string
  endTime: string
}

export function generateAvailableSlots(
  date: string,
  schedule: SlotSchedule,
  booked: BookedInterval[],
  timeZone: string,
  now: Date,
): AvailableSlot[] {
  const scheduleStart = formatDatabaseTime(schedule.startTime)
  const scheduleEnd = formatDatabaseTime(schedule.endTime)
  const [startHour, startMinute] = scheduleStart.split(':').map(Number)
  const [endHour, endMinute] = scheduleEnd.split(':').map(Number)
  const startsAtMinute = startHour * 60 + startMinute
  const endsAtMinute = endHour * 60 + endMinute
  const breakStart = schedule.breakStart ? formatDatabaseTime(schedule.breakStart) : null
  const breakEnd = schedule.breakEnd ? formatDatabaseTime(schedule.breakEnd) : null
  const breakStartMinute = breakStart ? Number(breakStart.slice(0, 2)) * 60 + Number(breakStart.slice(3)) : null
  const breakEndMinute = breakEnd ? Number(breakEnd.slice(0, 2)) * 60 + Number(breakEnd.slice(3)) : null
  const today = getClinicDateKey(now, timeZone) === date
  const minimumStartTime = today ? new Date(now.getTime() + 30 * 60_000) : null
  const slots: AvailableSlot[] = []

  for (
    let startMinute = startsAtMinute;
    startMinute + schedule.slotDurationMinutes <= endsAtMinute;
    startMinute += schedule.slotDurationMinutes
  ) {
    const endMinute = startMinute + schedule.slotDurationMinutes
    const overlapsBreak = breakStartMinute !== null
      && breakEndMinute !== null
      && startMinute < breakEndMinute
      && endMinute > breakStartMinute

    if (overlapsBreak) {
      continue
    }

    const localStart = `${String(Math.floor(startMinute / 60)).padStart(2, '0')}:${String(startMinute % 60).padStart(2, '0')}`
    const localEnd = `${String(Math.floor(endMinute / 60)).padStart(2, '0')}:${String(endMinute % 60).padStart(2, '0')}`
    const start = localTimeToUtc(date, localStart, timeZone)
    const end = localTimeToUtc(date, localEnd, timeZone)

    if (minimumStartTime && start < minimumStartTime) {
      continue
    }

    if (booked.some((appointment) => appointment.startTime < end && appointment.endTime > start)) {
      continue
    }

    slots.push({ startTime: start.toISOString(), endTime: end.toISOString() })
  }

  return slots
}

export async function listAvailableSlots(
  specialtyId: string,
  date: string,
  now = new Date(),
  timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC',
  client: PrismaClient = prisma,
) {
  const weekday = getClinicWeekday(date)
  const doctors = await client.doctorProfile.findMany({
    where: {
      specialtyId,
      isAvailable: true,
      user: { isActive: true },
      schedules: { some: { dayOfWeek: weekday } },
    },
    include: {
      user: { select: { id: true, firstName: true, lastName: true } },
      specialty: { select: { id: true, name: true } },
      schedules: { where: { dayOfWeek: weekday } },
    },
    orderBy: [{ user: { lastName: 'asc' } }, { user: { firstName: 'asc' } }],
  })

  if (doctors.length === 0) {
    return []
  }

  const dateValue = new Date(`${date}T00:00:00.000Z`)
  const bookedAppointments = await client.appointment.findMany({
    where: {
      doctorId: { in: doctors.map(({ id }) => id) },
      appointmentDate: dateValue,
      status: { not: AppointmentStatus.CANCELLED },
    },
    select: { doctorId: true, startTime: true, endTime: true },
  })
  const bookingsByDoctor = new Map<string, BookedInterval[]>()

  for (const appointment of bookedAppointments) {
    const doctorBookings = bookingsByDoctor.get(appointment.doctorId) ?? []
    doctorBookings.push({ startTime: appointment.startTime, endTime: appointment.endTime })
    bookingsByDoctor.set(appointment.doctorId, doctorBookings)
  }

  return doctors.map((doctor) => ({
    doctorId: doctor.id,
    doctorName: `${doctor.user.firstName} ${doctor.user.lastName}`,
    specialtyId: doctor.specialty.id,
    specialty: doctor.specialty.name,
    availableSlots: doctor.schedules.flatMap((schedule) =>
      generateAvailableSlots(
        date,
        schedule,
        bookingsByDoctor.get(doctor.id) ?? [],
        timeZone,
        now,
      ),
    ),
  }))
}

export function appointmentDateValue(date: string) {
  return new Date(`${date}T00:00:00.000Z`)
}

export function slotAlreadyBookedError() {
  return new Error('That appointment slot is no longer available.')
}

export function isSlotConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}
