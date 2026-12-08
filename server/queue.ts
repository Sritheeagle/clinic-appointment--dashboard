import {
  AppointmentStatus,
  NotificationType,
  Prisma,
} from './generated/prisma/client.js'
import { getMetaConfiguration, type WhatsAppPayload } from './notifications/meta-whatsapp.js'
import { formatClinicTime } from './time.js'

type Transaction = Prisma.TransactionClient

const activeQueueStatuses: AppointmentStatus[] = [AppointmentStatus.IN_QUEUE]

function notificationPayload(appointment: {
  id: string
  appointmentDate: Date
  startTime: Date
  tokenNumber: number
  patient: { firstName: string; phone: string | null; whatsappConsent: boolean }
  doctor: { user: { firstName: string; lastName: string } }
  specialty: { name: string }
}, estimatedWaitMinutes?: number): WhatsAppPayload | null {
  if (!appointment.patient.whatsappConsent || !appointment.patient.phone || !getMetaConfiguration()) {
    return null
  }

  const timeZone = process.env.CLINIC_TIME_ZONE ?? 'UTC'

  return {
    to: appointment.patient.phone,
    firstName: appointment.patient.firstName,
    doctorName: `Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`,
    specialty: appointment.specialty.name,
    appointmentDate: appointment.appointmentDate.toISOString().slice(0, 10),
    appointmentTime: formatClinicTime(appointment.startTime, timeZone),
    tokenNumber: appointment.tokenNumber,
    estimatedWaitMinutes,
  }
}

async function enqueueNotification(
  transaction: Transaction,
  appointment: Parameters<typeof notificationPayload>[0],
  type: NotificationType,
  estimatedWaitMinutes?: number,
) {
  const payload = notificationPayload(appointment, estimatedWaitMinutes)

  if (!payload) {
    return false
  }

  await transaction.notificationOutbox.createMany({
    data: [{
      appointmentId: appointment.id,
      type,
      dedupeKey: `${type}:${appointment.id}`,
      payload: payload as Prisma.InputJsonValue,
    }],
    skipDuplicates: true,
  })

  return true
}

export async function enqueueBookingConfirmation(
  transaction: Transaction,
  appointment: Parameters<typeof notificationPayload>[0],
) {
  return enqueueNotification(transaction, appointment, NotificationType.BOOKING_CONFIRMATION)
}

export async function recalculateQueue(
  transaction: Transaction,
  doctorId: string,
  queueDate: Date,
  now = new Date(),
) {
  const doctor = await transaction.doctorProfile.findUnique({
    where: { id: doctorId },
    select: { averageConsultationMinutes: true },
  })

  if (!doctor) {
    throw new Error('Doctor profile was not found while recalculating the queue.')
  }

  const queueDay = await transaction.doctorQueueDay.findUnique({
    where: { doctorId_queueDate: { doctorId, queueDate } },
    select: { delayBufferMinutes: true },
  })
  const delayBuffer = queueDay?.delayBufferMinutes ?? 0
  const waiting = await transaction.appointment.findMany({
    where: {
      doctorId,
      appointmentDate: queueDate,
      status: { in: activeQueueStatuses },
    },
    include: {
      patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { name: true } },
    },
    orderBy: [{ isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }, { createdAt: 'asc' }],
  })

  for (const [index, appointment] of waiting.entries()) {
    const waitMinutes = index * doctor.averageConsultationMinutes + delayBuffer
    const estimatedStartTime = new Date(now.getTime() + waitMinutes * 60_000)

    await transaction.appointment.update({
      where: { id: appointment.id },
      data: { estimatedStartTime },
    })

    const delayedByMinutes = Math.ceil((estimatedStartTime.getTime() - appointment.startTime.getTime()) / 60_000)

    if (delayedByMinutes > 15 && !appointment.delayNotifiedAt) {
      const enqueued = await enqueueNotification(
        transaction,
        appointment,
        NotificationType.DELAY_ALERT,
        waitMinutes,
      )

      if (enqueued) {
        await transaction.appointment.update({
          where: { id: appointment.id },
          data: { delayNotifiedAt: now },
        })
      }
    }
  }

  return waiting.length
}

export async function updateQueueAfterStatusChange(
  transaction: Transaction,
  doctorId: string,
  queueDate: Date,
  previousStatus: AppointmentStatus,
  status: AppointmentStatus,
  changedAppointment: {
    id?: string
    endTime: Date
    tokenNumber: number
  },
  now = new Date(),
) {
  if (previousStatus === AppointmentStatus.PENDING && status === AppointmentStatus.CONFIRMED && changedAppointment.id) {
    const confirmedAppointment = await transaction.appointment.findUnique({
      where: { id: changedAppointment.id },
      select: {
        id: true,
        appointmentDate: true,
        startTime: true,
        tokenNumber: true,
        patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
        doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
    })

    if (confirmedAppointment) {
      await enqueueBookingConfirmation(transaction, confirmedAppointment)
    }
    return
  }

  if (status === AppointmentStatus.IN_QUEUE || status === AppointmentStatus.IN_CONSULTATION) {
    await recalculateQueue(transaction, doctorId, queueDate, now)
    return
  }

  if (status === AppointmentStatus.NO_SHOW && previousStatus === AppointmentStatus.IN_QUEUE) {
    await recalculateQueue(transaction, doctorId, queueDate, now)
    return
  }

  if (status !== AppointmentStatus.COMPLETED) {
    return
  }

  const delayMinutes = Math.max(
    0,
    Math.ceil((now.getTime() - changedAppointment.endTime.getTime()) / 60_000),
  )

  if (delayMinutes > 0) {
    await transaction.doctorQueueDay.upsert({
      where: { doctorId_queueDate: { doctorId, queueDate } },
      create: { doctorId, queueDate, delayBufferMinutes: delayMinutes },
      update: { delayBufferMinutes: { increment: delayMinutes } },
    })
  }

  const nextPatient = await transaction.appointment.findFirst({
    where: {
      doctorId,
      appointmentDate: queueDate,
      status: AppointmentStatus.IN_QUEUE,
    },
    include: {
      patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { name: true } },
    },
    orderBy: [{ isEmergency: 'desc' }, { startTime: 'asc' }, { tokenNumber: 'asc' }],
  })

  if (nextPatient) {
    await enqueueNotification(transaction, nextPatient, NotificationType.QUEUE_READY)
  }

  await recalculateQueue(transaction, doctorId, queueDate, now)
}
