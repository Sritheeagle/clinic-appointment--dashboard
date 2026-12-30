import { AppointmentStatus, type Prisma, type PrismaClient } from './generated/prisma/client.js'
import { DEFAULT_CLINIC_ID, DEFAULT_CLINIC_SLUG } from './config.js'

export type ClinicPolicyConfig = {
  id: string
  slug: string
  name: string
  tagline: string
  accentColor: string
  timeZone: string
  gracePeriodMinutes: number
  maxRequeueCount: number
  reservationHoldMinutes: number
  consultationFeePaise: number
  emergencyFeePaise: number
  requirePaymentBeforeConfirm: boolean
  allowWalkInAtClinicPay: boolean
  walkInDailyCapacity: number
}

export async function resolveClinicPolicy(
  db: Pick<PrismaClient, 'clinic'> | Prisma.TransactionClient,
  clinicId = DEFAULT_CLINIC_ID,
  environment = process.env,
): Promise<ClinicPolicyConfig> {
  const defaultFee = Number(environment.CLINIC_CONSULTATION_FEE_PAISE ?? 200)
  const defaultEmergency = Number(environment.CLINIC_EMERGENCY_FEE_PAISE ?? 500)
  const defaultGrace = Number(environment.CLINIC_GRACE_PERIOD_MINUTES ?? 10)
  const defaultMaxRequeue = Number(environment.CLINIC_MAX_REQUEUE_COUNT ?? 2)
  const defaultHoldMin = Number(environment.CLINIC_RESERVATION_HOLD_MINUTES ?? 15)
  const defaultWalkInCap = Number(environment.CLINIC_WALKIN_DAILY_CAPACITY ?? 20)
  const reqPayRaw = environment.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM?.trim().toLowerCase()
  const defaultRequirePay = reqPayRaw === 'true'
    ? true
    : reqPayRaw === 'false'
      ? false
      : environment.NODE_ENV === 'production'

  const fallback: ClinicPolicyConfig = {
    id: clinicId || DEFAULT_CLINIC_ID,
    slug: environment.CLINIC_SLUG?.trim() || DEFAULT_CLINIC_SLUG,
    name: environment.CLINIC_NAME?.trim() || 'Carepoint Clinic',
    tagline: environment.CLINIC_TAGLINE?.trim() || 'SriVoraTech Outpatient Queue & Booking',
    accentColor: environment.CLINIC_ACCENT_COLOR?.trim() || '#166534',
    timeZone: environment.CLINIC_TIME_ZONE?.trim() || 'Asia/Kolkata',
    gracePeriodMinutes: Number.isInteger(defaultGrace) && defaultGrace >= 1 ? defaultGrace : 10,
    maxRequeueCount: Number.isInteger(defaultMaxRequeue) && defaultMaxRequeue >= 1 ? defaultMaxRequeue : 2,
    reservationHoldMinutes: Number.isInteger(defaultHoldMin) && defaultHoldMin >= 5 ? defaultHoldMin : 15,
    consultationFeePaise: Number.isInteger(defaultFee) && defaultFee > 0 ? defaultFee : 200,
    emergencyFeePaise: Number.isInteger(defaultEmergency) && defaultEmergency > 0 ? defaultEmergency : 500,
    requirePaymentBeforeConfirm: defaultRequirePay,
    allowWalkInAtClinicPay: true,
    walkInDailyCapacity: Number.isInteger(defaultWalkInCap) && defaultWalkInCap >= 1 ? defaultWalkInCap : 20,
  }

  const clinicClient = (db as { clinic?: { findUnique?: (args: unknown) => Promise<Partial<ClinicPolicyConfig> | null> } }).clinic
  if (typeof clinicClient?.findUnique !== 'function') {
    return fallback
  }

  try {
    const row = await clinicClient.findUnique({ where: { id: fallback.id } })
    if (!row) return fallback
    return {
      id: row.id ?? fallback.id,
      slug: row.slug ?? fallback.slug,
      name: row.name ?? fallback.name,
      tagline: row.tagline ?? fallback.tagline,
      accentColor: row.accentColor ?? fallback.accentColor,
      timeZone: row.timeZone ?? fallback.timeZone,
      gracePeriodMinutes: row.gracePeriodMinutes ?? fallback.gracePeriodMinutes,
      maxRequeueCount: row.maxRequeueCount ?? fallback.maxRequeueCount,
      reservationHoldMinutes: row.reservationHoldMinutes ?? fallback.reservationHoldMinutes,
      consultationFeePaise: row.consultationFeePaise ?? fallback.consultationFeePaise,
      emergencyFeePaise: row.emergencyFeePaise ?? fallback.emergencyFeePaise,
      requirePaymentBeforeConfirm: row.requirePaymentBeforeConfirm ?? fallback.requirePaymentBeforeConfirm,
      allowWalkInAtClinicPay: row.allowWalkInAtClinicPay ?? fallback.allowWalkInAtClinicPay,
      walkInDailyCapacity: row.walkInDailyCapacity ?? fallback.walkInDailyCapacity,
    }
  } catch {
    return fallback
  }
}

export async function recordAuditLog(
  db: PrismaClient | Prisma.TransactionClient,
  entry: {
    clinicId?: string
    actorUserId?: string | null
    actorRole?: string | null
    action: string
    resourceType: string
    resourceId?: string | null
    summary: string
  },
) {
  const client = (db as { clinicAuditLog?: { create?: (args: unknown) => Promise<unknown> } }).clinicAuditLog
  if (typeof client?.create !== 'function') {
    return null
  }
  try {
    return await client.create({
      data: {
        clinicId: entry.clinicId || DEFAULT_CLINIC_ID,
        actorUserId: entry.actorUserId ?? null,
        actorRole: entry.actorRole ?? null,
        action: entry.action.slice(0, 80),
        resourceType: entry.resourceType.slice(0, 60),
        resourceId: entry.resourceId ? entry.resourceId.slice(0, 80) : null,
        summary: entry.summary.slice(0, 300),
      },
    })
  } catch {
    return null
  }
}

export async function recordAppointmentStateEvent(
  db: PrismaClient | Prisma.TransactionClient,
  entry: {
    clinicId?: string
    appointmentId: string
    actorUserId?: string | null
    actorRole?: string | null
    eventType: string
    fromStatus?: AppointmentStatus | null
    toStatus?: AppointmentStatus | null
    fromQueuePos?: number | null
    toQueuePos?: number | null
    reason?: string | null
    metadata?: Record<string, unknown> | null
  },
) {
  const client = (db as { appointmentStateEvent?: { create?: (args: unknown) => Promise<unknown> } }).appointmentStateEvent
  if (typeof client?.create !== 'function') {
    return null
  }
  try {
    return await client.create({
      data: {
        clinicId: entry.clinicId || DEFAULT_CLINIC_ID,
        appointmentId: entry.appointmentId,
        actorUserId: entry.actorUserId ?? null,
        actorRole: entry.actorRole ?? null,
        eventType: entry.eventType.slice(0, 60),
        fromStatus: entry.fromStatus ?? null,
        toStatus: entry.toStatus ?? null,
        fromQueuePos: entry.fromQueuePos ?? null,
        toQueuePos: entry.toQueuePos ?? null,
        reason: entry.reason ? entry.reason.slice(0, 500) : null,
        metadata: (entry.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    })
  } catch {
    return null
  }
}

export async function recordConsentEvent(
  db: PrismaClient | Prisma.TransactionClient,
  entry: {
    clinicId?: string
    userId: string
    channel: string
    granted: boolean
    purpose: string
    recordedByUserId?: string | null
  },
) {
  const client = (db as { consentRecord?: { create?: (args: unknown) => Promise<unknown> } }).consentRecord
  if (typeof client?.create !== 'function') {
    return null
  }
  try {
    return await client.create({
      data: {
        clinicId: entry.clinicId || DEFAULT_CLINIC_ID,
        userId: entry.userId,
        channel: entry.channel.slice(0, 40),
        granted: entry.granted,
        purpose: entry.purpose.slice(0, 120),
        recordedByUserId: entry.recordedByUserId ?? null,
      },
    })
  } catch {
    return null
  }
}
