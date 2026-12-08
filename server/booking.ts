import {
  AppointmentStatus,
  Prisma,
  type PrismaClient,
} from './generated/prisma/client.js'
import { getConsultationFeePaise } from './payments.js'
import { enqueueBookingConfirmation } from './queue.js'
import { sanitizePlainText } from './security.js'
import { appointmentDateValue, generateAvailableSlots } from './slots.js'
import { getClinicWeekday } from './time.js'

export type CreateAppointmentInput = {
  patientId: string
  doctorId: string
  specialtyId: string
  appointmentDate: string
  requestedStart: Date
  timeZone: string
  status?: typeof AppointmentStatus.CONFIRMED | typeof AppointmentStatus.PENDING
  isEmergency?: boolean
  dependantId?: string | null
  patientGender?: string | null
  patientAge?: number | null
  patientMobile?: string | null
  healthIssue?: string | null
  vitals?: string | null
}

/**
 * Validates slot availability under a doctor row lock, creates an appointment
 * with the next sequential token number, and enqueues confirmation when CONFIRMED.
 */
export async function createConfirmedAppointment(
  prisma: PrismaClient,
  input: CreateAppointmentInput,
) {
  const {
    patientId,
    doctorId,
    specialtyId,
    appointmentDate,
    requestedStart,
    timeZone,
    status = AppointmentStatus.CONFIRMED,
    isEmergency = false,
    dependantId = null,
    patientGender = null,
    patientAge = null,
    patientMobile = null,
    healthIssue = null,
    vitals = null,
  } = input

  return prisma.$transaction(async (transaction) => {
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
    const dateValue = appointmentDateValue(appointmentDate)
    let slotEndTime: Date

    if (isEmergency) {
      const durationMinutes = Math.max(5, doctor.averageConsultationMinutes || 15)
      slotEndTime = new Date(requestedStart.getTime() + durationMinutes * 60_000)
    } else {
      if (!schedule) {
        return { error: 'The doctor does not have a schedule for that day.' as const }
      }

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

      slotEndTime = new Date(selectedSlot.endTime)
    }

    const previousAppointment = await transaction.appointment.findFirst({
      where: { doctorId, appointmentDate: dateValue },
      orderBy: { tokenNumber: 'desc' },
      select: { tokenNumber: true },
    })
    const cleanGender = patientGender ? sanitizePlainText(patientGender, 30) : null
    const cleanMobile = patientMobile ? sanitizePlainText(patientMobile, 20) : null
    const cleanIssue = healthIssue ? sanitizePlainText(healthIssue, 1000) : null
    const cleanVitals = vitals ? sanitizePlainText(vitals, 1000) : null

    const appointment = await transaction.appointment.create({
      data: {
        patientId,
        doctorId,
        specialtyId,
        appointmentDate: dateValue,
        startTime: requestedStart,
        endTime: slotEndTime,
        status,
        isEmergency,
        tokenNumber: (previousAppointment?.tokenNumber ?? 0) + 1,
        dependantId,
        patientGender: cleanGender,
        patientAge,
        patientMobile: cleanMobile,
        healthIssue: cleanIssue,
        vitals: cleanVitals,
        consultationFeePaise: getConsultationFeePaise(isEmergency),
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
        patientGender: true,
        patientAge: true,
        patientMobile: true,
        healthIssue: true,
        vitals: true,
        estimatedStartTime: true,
        consultationFeePaise: true,
        paymentStatus: true,
        patient: { select: { id: true, firstName: true, lastName: true, phone: true, whatsappConsent: true } },
        dependant: { select: { id: true, fullName: true, relationship: true, age: true, gender: true } },
        doctor: { select: { id: true, user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { id: true, name: true } },
      },
    })
    const notificationQueued = status === AppointmentStatus.CONFIRMED
      ? await enqueueBookingConfirmation(transaction, appointment)
      : false

    return { appointment, notificationQueued }
  })
}
