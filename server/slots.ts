import { AppointmentStatus, Prisma, type PrismaClient } from './generated/prisma/client.js'
import { prisma } from './db.js'
import {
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
  clinicId?: string,
) {
  const weekday = getClinicWeekday(date)
  const doctors = await client.doctorProfile.findMany({
    where: {
      specialtyId,
      ...(clinicId ? { clinicId } : {}),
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
      status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
    },
    select: { doctorId: true, startTime: true, endTime: true, isUnreservedWalkIn: true },
  })
  const bookingsByDoctor = new Map<string, BookedInterval[]>()

  for (const appointment of bookedAppointments) {
    if ((appointment as { isUnreservedWalkIn?: boolean }).isUnreservedWalkIn) continue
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

export type SpecialtySlotAvailability = {
  doctors: Awaited<ReturnType<typeof listAvailableSlots>>
  availabilityReason: 'AVAILABLE' | 'NO_DOCTOR_IN_SPECIALTY' | 'NO_TIMES_ON_DATE'
  nextAvailableDate: string | null
  nextAvailableByDoctor: Array<{
    doctorId: string
    doctorName: string
    specialty: string
    nextAvailableDate: string | null
  }>
}

function addDaysToDateKey(dateKey: string, days: number) {
  const value = new Date(`${dateKey}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

export async function listSpecialtySlotAvailability(
  specialtyId: string,
  date: string,
  now = new Date(),
  timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC',
  client: PrismaClient = prisma,
  lookaheadDays = 14,
  clinicId?: string,
): Promise<SpecialtySlotAvailability> {
  const specialtyDoctors = await client.doctorProfile.findMany({
    where: {
      specialtyId,
      ...(clinicId ? { clinicId } : {}),
      isAvailable: true,
      user: { isActive: true },
    },
    include: {
      user: { select: { id: true, firstName: true, lastName: true } },
      specialty: { select: { id: true, name: true } },
      schedules: true,
    },
    orderBy: [{ user: { lastName: 'asc' } }, { user: { firstName: 'asc' } }],
  })

  if (specialtyDoctors.length === 0) {
    return {
      doctors: [],
      availabilityReason: 'NO_DOCTOR_IN_SPECIALTY',
      nextAvailableDate: null,
      nextAvailableByDoctor: [],
    }
  }

  const todayKey = getClinicDateKey(now, timeZone)
  const maxDateKey = addDaysToDateKey(todayKey, 90)
  const searchDates: string[] = [date]

  for (let offset = 1; offset <= lookaheadDays; offset += 1) {
    const candidate = addDaysToDateKey(date, offset)
    if (candidate <= maxDateKey) {
      searchDates.push(candidate)
    }
  }

  const startValue = appointmentDateValue(searchDates[0])
  const endValue = appointmentDateValue(searchDates[searchDates.length - 1])
  const bookedAppointments = await client.appointment.findMany({
    where: {
      doctorId: { in: specialtyDoctors.map(({ id }) => id) },
      appointmentDate: { gte: startValue, lte: endValue },
      status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
    },
    select: { doctorId: true, appointmentDate: true, startTime: true, endTime: true, isUnreservedWalkIn: true },
  })

  const bookingsByDoctorAndDate = new Map<string, BookedInterval[]>()
  for (const appointment of bookedAppointments) {
    if ((appointment as { isUnreservedWalkIn?: boolean }).isUnreservedWalkIn) continue
    const appointmentDateKey = appointment.appointmentDate.toISOString().slice(0, 10)
    const key = `${appointment.doctorId}:${appointmentDateKey}`
    const list = bookingsByDoctorAndDate.get(key) ?? []
    list.push({ startTime: appointment.startTime, endTime: appointment.endTime })
    bookingsByDoctorAndDate.set(key, list)
  }

  const requestedWeekday = getClinicWeekday(date)
  const doctors = specialtyDoctors
    .filter((doctor) => doctor.schedules.some((schedule) => schedule.dayOfWeek === requestedWeekday))
    .map((doctor) => {
      const booked = bookingsByDoctorAndDate.get(`${doctor.id}:${date}`) ?? []
      return {
        doctorId: doctor.id,
        doctorName: `${doctor.user.firstName} ${doctor.user.lastName}`,
        specialtyId: doctor.specialty.id,
        specialty: doctor.specialty.name,
        availableSlots: doctor.schedules
          .filter((schedule) => schedule.dayOfWeek === requestedWeekday)
          .flatMap((schedule) => generateAvailableSlots(date, schedule, booked, timeZone, now)),
      }
    })

  const hasOpenSlotOnDate = doctors.some((doctor) => doctor.availableSlots.length > 0)
  let nextAvailableDate: string | null = null
  const nextAvailableByDoctor = specialtyDoctors.map((doctor) => {
    const doctorTodaySlots = doctors.find((entry) => entry.doctorId === doctor.id)?.availableSlots ?? []
    if (doctorTodaySlots.length > 0) {
      return {
        doctorId: doctor.id,
        doctorName: `${doctor.user.firstName} ${doctor.user.lastName}`,
        specialty: doctor.specialty.name,
        nextAvailableDate: date,
      }
    }

    let foundDate: string | null = null
    for (const candidateDate of searchDates.slice(1)) {
      const candidateWeekday = getClinicWeekday(candidateDate)
      const matchingSchedules = doctor.schedules.filter((schedule) => schedule.dayOfWeek === candidateWeekday)
      if (matchingSchedules.length === 0) continue

      const booked = bookingsByDoctorAndDate.get(`${doctor.id}:${candidateDate}`) ?? []
      const hasSlots = matchingSchedules.some(
        (schedule) => generateAvailableSlots(candidateDate, schedule, booked, timeZone, now).length > 0,
      )
      if (hasSlots) {
        foundDate = candidateDate
        break
      }
    }

    if (foundDate && (!nextAvailableDate || foundDate < nextAvailableDate)) {
      nextAvailableDate = foundDate
    }

    return {
      doctorId: doctor.id,
      doctorName: `${doctor.user.firstName} ${doctor.user.lastName}`,
      specialty: doctor.specialty.name,
      nextAvailableDate: foundDate,
    }
  })

  return {
    doctors,
    availabilityReason: hasOpenSlotOnDate ? 'AVAILABLE' : 'NO_TIMES_ON_DATE',
    nextAvailableDate,
    nextAvailableByDoctor,
  }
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
