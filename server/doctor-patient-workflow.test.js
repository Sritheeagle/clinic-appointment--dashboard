import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import bcrypt from 'bcryptjs'
import { test } from 'node:test'
import { Prisma } from './generated/prisma/client.js'
import { createApp } from './app.ts'
import { getClinicDateKey } from './time.ts'

process.env.JWT_SECRET ??= 'test-only-secret-with-more-than-thirty-two-bytes'

export function createStatefulClinicPrisma() {
  const clinics = [
    {
      id: '00000000-0000-4000-8000-000000000099',
      slug: 'carepoint',
      name: 'SriVoraTech Carepoint Clinic',
      tagline: 'Trusted Outpatient Care',
      accentColor: '#166534',
      timeZone: 'Asia/Kolkata',
      consultationFeePaise: 200,
      emergencyFeePaise: 500,
      gracePeriodMinutes: 10,
      maxRequeueCount: 2,
      reservationHoldMinutes: 10,
      requirePaymentBeforeConfirm: true,
      allowWalkInAtClinicPay: true,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]
  const specialties = [
    { id: '00000000-0000-4000-8000-000000000001', clinicId: '00000000-0000-4000-8000-000000000099', name: 'Dentistry', description: 'Dental OP', isActive: true, createdAt: new Date() },
    { id: '00000000-0000-4000-8000-000000000002', clinicId: '00000000-0000-4000-8000-000000000099', name: 'Dermatology', description: 'Skin OP', isActive: true, createdAt: new Date() },
  ]
  const users = []
  const patientProfiles = []
  const caregiverAuthorizations = []
  const doctorProfiles = []
  const schedules = []
  const queueDays = []
  const doctorSessions = []
  const dependants = []
  const appointments = []
  const stateEvents = []
  const medicalHistories = []
  const payments = []
  const refundRequests = []
  const consentRecords = []
  const auditLogs = []
  const outageBatches = []
  const helpDeskTickets = []
  const resetRequests = []
  const outbox = []
  const whatsappSessions = new Map()
  let txChain = Promise.resolve()

  const hydrateDoctor = (doc) => {
    const user = users.find((u) => u.id === doc.userId)
    const specialty = specialties.find((s) => s.id === doc.specialtyId)
    const docSchedules = schedules.filter((s) => s.doctorId === doc.id)
    return {
      ...doc,
      user: user ? { ...user } : null,
      specialty: specialty ? { ...specialty } : null,
      schedules: docSchedules.map((s) => ({ ...s })),
    }
  }

  const hydrateAppointment = (appt) => {
    const patient = users.find((u) => u.id === appt.patientId)
    const patientProfile = appt.patientProfileId
      ? patientProfiles.find((p) => p.id === appt.patientProfileId) ?? null
      : null
    const dependant = appt.dependantId ? dependants.find((d) => d.id === appt.dependantId) ?? null : null
    const doc = doctorProfiles.find((d) => d.id === appt.doctorId)
    const docUser = doc ? users.find((u) => u.id === doc.userId) : null
    const specialty = specialties.find((s) => s.id === appt.specialtyId)
    const medicalHistory = medicalHistories.find((m) => m.appointmentId === appt.id) ?? null
    const apptPayments = payments.filter((p) => p.appointmentId === appt.id)
    const apptRefunds = refundRequests.filter((r) => r.appointmentId === appt.id)
    return {
      ...appt,
      patient: patient ? { ...patient } : null,
      patientProfile,
      dependant: dependant ? { ...dependant } : null,
      doctor: doc ? { ...doc, user: docUser ? { ...docUser } : null } : null,
      specialty: specialty ? { ...specialty } : null,
      medicalHistory: medicalHistory ? { ...medicalHistory } : null,
      payments: apptPayments,
      refundRequests: apptRefunds,
    }
  }

  const matchesDateFilter = (value, filter) => {
    if (!filter) return true
    const t = new Date(value).getTime()
    if (filter instanceof Date) return t === filter.getTime()
    if (filter.gt && !(t > new Date(filter.gt).getTime())) return false
    if (filter.gte && !(t >= new Date(filter.gte).getTime())) return false
    if (filter.lt && !(t < new Date(filter.lt).getTime())) return false
    if (filter.lte && !(t <= new Date(filter.lte).getTime())) return false
    return true
  }

  const matchesWhereClause = (item, clause) => {
    if (!clause) return true
    for (const [key, val] of Object.entries(clause)) {
      if (key === 'OR' && Array.isArray(val)) {
        if (!val.some((sub) => matchesWhereClause(item, sub))) return false
        continue
      }
      if (key === 'AND' && Array.isArray(val)) {
        if (!val.every((sub) => matchesWhereClause(item, sub))) return false
        continue
      }
      if (val && typeof val === 'object' && !(val instanceof Date)) {
        if (val.in && !val.in.includes(item[key])) return false
        if (val.not !== undefined && item[key] === val.not) return false
        if (val.notIn && val.notIn.includes(item[key])) return false
        if (val.contains && !String(item[key] || '').toLowerCase().includes(String(val.contains).toLowerCase())) return false
        if (val.gt || val.gte || val.lt || val.lte) {
          if (!matchesDateFilter(item[key], val)) return false
        }
      } else if (val instanceof Date) {
        if (new Date(item[key]).getTime() !== val.getTime()) return false
      } else if (item[key] !== val) {
        return false
      }
    }
    return true
  }

  const filterAppointments = (where = {}) => appointments.filter((appt) => {
    if (where.id) {
      if (typeof where.id === 'string' && appt.id !== where.id) return false
      if (where.id.in && !where.id.in.includes(appt.id)) return false
      if (where.id.not && appt.id === where.id.not) return false
    }
    if (where.clinicId && (appt.clinicId ?? '00000000-0000-4000-8000-000000000099') !== where.clinicId) return false
    if (where.patientId && appt.patientId !== where.patientId) return false
    if (where.patientProfileId && appt.patientProfileId !== where.patientProfileId) return false
    if (where.doctorId && appt.doctorId !== where.doctorId) return false
    if (where.specialtyId && appt.specialtyId !== where.specialtyId) return false
    if (where.idempotencyKey && appt.idempotencyKey !== where.idempotencyKey) return false
    if (where.isEmergency !== undefined && appt.isEmergency !== where.isEmergency) return false
    if (where.isUnreservedWalkIn !== undefined && Boolean(appt.isUnreservedWalkIn) !== where.isUnreservedWalkIn) return false
    if (where.disruptionStatus) {
      if (typeof where.disruptionStatus === 'string' && appt.disruptionStatus !== where.disruptionStatus) return false
      if (where.disruptionStatus.in && !where.disruptionStatus.in.includes(appt.disruptionStatus)) return false
    }
    if (where.appointmentDate && !matchesDateFilter(appt.appointmentDate, where.appointmentDate)) return false
    if (where.startTime && !matchesDateFilter(appt.startTime, where.startTime)) return false
    if (where.reservedUntil && !matchesDateFilter(appt.reservedUntil, where.reservedUntil)) return false
    if (where.holdExpiresAt && !matchesDateFilter(appt.holdExpiresAt, where.holdExpiresAt)) return false
    if (where.NOT && matchesWhereClause(appt, where.NOT)) return false
    if (where.createdAt && !matchesDateFilter(appt.createdAt, where.createdAt)) return false
    if (where.tokenNumber) {
      if (where.tokenNumber.not === null && appt.tokenNumber === null) return false
    }
    if (where.status) {
      if (typeof where.status === 'string' && appt.status !== where.status) return false
      if (where.status.in && !where.status.in.includes(appt.status)) return false
      if (where.status.not && appt.status === where.status.not) return false
      if (where.status.notIn && where.status.notIn.includes(appt.status)) return false
    }
    if (where.OR && !where.OR.some((clause) => matchesWhereClause(appt, clause))) return false
    return true
  })

  const prisma = {
    clinics,
    specialties,
    users,
    patientProfiles,
    caregiverAuthorizations,
    doctorProfiles,
    schedules,
    doctorSessions,
    appointments,
    stateEvents,
    payments,
    refundRequests,
    dependants,
    medicalHistories,
    consentRecords,
    auditLogs,
    outageBatches,
    outbox,
    clinic: {
      findFirst: async ({ where } = {}) => clinics.find((c) => (!where?.id || c.id === where.id) && (!where?.slug || c.slug === where.slug) && (!where?.isActive || c.isActive === where.isActive)) ?? clinics[0] ?? null,
      findUnique: async ({ where }) => clinics.find((c) => (where.id && c.id === where.id) || (where.slug && c.slug === where.slug)) ?? null,
      findMany: async () => [...clinics],
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data }
        clinics.push(created)
        return created
      },
      upsert: async ({ where, create, update }) => {
        const existing = clinics.find((c) => (where.id && c.id === where.id) || (where.slug && c.slug === where.slug))
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() })
          return existing
        }
        const created = { id: where.id || randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create }
        clinics.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const existing = clinics.find((c) => c.id === where.id)
        Object.assign(existing, data, { updatedAt: new Date() })
        return existing
      },
    },
    specialty: {
      findMany: async ({ where } = {}) => specialties.filter((s) => (
        (where?.isActive === undefined || s.isActive === where.isActive)
        && (!where?.clinicId || s.clinicId === where.clinicId)
      )),
      findUnique: async ({ where }) => specialties.find((s) => s.id === where.id || s.name === where.name) ?? null,
      create: async ({ data }) => {
        const created = { id: randomUUID(), clinicId: '00000000-0000-4000-8000-000000000099', isActive: true, createdAt: new Date(), ...data }
        specialties.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = specialties.find((s) => s.id === where.id)
        Object.assign(found, data)
        return found
      },
      count: async ({ where } = {}) => specialties.filter((s) => (where?.isActive === undefined ? true : s.isActive === where.isActive)).length,
    },
    user: {
      findUnique: async ({ where }) => {
        const found = users.find((u) => (
          (where.id && u.id === where.id)
          || (where.email && u.email === where.email)
          || (where.username && u.username === where.username)
          || (where.phone && u.phone === where.phone)
        ))
        if (!found) return null
        const doc = doctorProfiles.find((d) => d.userId === found.id)
        return { ...found, doctorProfile: doc ? hydrateDoctor(doc) : null }
      },
      findMany: async ({ where } = {}) => users
        .filter((u) => {
          if (where?.clinicId && u.clinicId !== where.clinicId) return false
          if (where?.role) {
            if (typeof where.role === 'string' && u.role !== where.role) return false
            if (where.role.in && !where.role.in.includes(u.role)) return false
          }
          if (where?.isActive !== undefined && u.isActive !== where.isActive) return false
          if (where?.OR && !where.OR.some((clause) => matchesWhereClause(u, clause))) return false
          return true
        })
        .map(({ passwordHash: _passwordHash, ...u }) => {
          const doc = doctorProfiles.find((d) => d.userId === u.id)
          return { ...u, doctorProfile: doc ? hydrateDoctor(doc) : null }
        }),
      create: async ({ data }) => {
        const userId = randomUUID()
        const { doctorProfile: nestedDoc, ...userFields } = data
        const createdUser = {
          id: userId,
          clinicId: '00000000-0000-4000-8000-000000000099',
          username: null,
          phone: null,
          whatsappConsent: false,
          mfaEnabled: false,
          mfaSecretEncrypted: null,
          isActive: true,
          lastLoginAt: null,
          passwordResetAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...userFields,
        }
        users.push(createdUser)

        let createdDoc = null
        if (nestedDoc?.create) {
          const docId = randomUUID()
          const { schedules: nestedSchedules, ...docFields } = nestedDoc.create
          createdDoc = {
            id: docId,
            userId,
            clinicId: createdUser.clinicId,
            isAvailable: true,
            averageConsultationMinutes: 15,
            ...docFields,
          }
          doctorProfiles.push(createdDoc)
          if (Array.isArray(nestedSchedules?.create)) {
            for (const sched of nestedSchedules.create) {
              schedules.push({ id: randomUUID(), doctorId: docId, ...sched })
            }
          }
        }
        return { ...createdUser, doctorProfile: createdDoc ? hydrateDoctor(createdDoc) : null }
      },
      update: async ({ where, data }) => {
        const found = users.find((u) => u.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return found
      },
    },
    patientProfile: {
      findUnique: async ({ where }) => patientProfiles.find((p) => p.id === where.id || p.userId === where.userId) ?? null,
      findFirst: async ({ where } = {}) => patientProfiles.find((p) => matchesWhereClause(p, where)) ?? null,
      findMany: async ({ where } = {}) => patientProfiles.filter((p) => matchesWhereClause(p, where)).map((p) => {
        const accountHolder = p.userId ? users.find((u) => u.id === p.userId) ?? null : null
        return { ...p, accountHolder }
      }),
      create: async ({ data }) => {
        const created = { id: randomUUID(), clinicId: '00000000-0000-4000-8000-000000000099', createdAt: new Date(), updatedAt: new Date(), ...data }
        patientProfiles.push(created)
        return created
      },
      upsert: async ({ where, create, update }) => {
        const existing = patientProfiles.find((p) => (where.id && p.id === where.id) || (where.userId && p.userId === where.userId))
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() })
          return existing
        }
        const created = { id: randomUUID(), clinicId: '00000000-0000-4000-8000-000000000099', createdAt: new Date(), updatedAt: new Date(), ...create }
        patientProfiles.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = patientProfiles.find((p) => p.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return found
      },
    },
    caregiverAuthorization: {
      findFirst: async ({ where } = {}) => caregiverAuthorizations.find((c) => matchesWhereClause(c, where)) ?? null,
      findMany: async ({ where } = {}) => caregiverAuthorizations.filter((c) => matchesWhereClause(c, where)),
      upsert: async ({ where, create, update }) => {
        const k = where.patientProfileId_caregiverUserId
        const existing = k
          ? caregiverAuthorizations.find((c) => c.patientProfileId === k.patientProfileId && c.caregiverUserId === k.caregiverUserId)
          : null
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() })
          return existing
        }
        const created = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create }
        caregiverAuthorizations.push(created)
        return created
      },
      updateMany: async ({ where, data }) => {
        const matched = caregiverAuthorizations.filter((c) => matchesWhereClause(c, where))
        for (const row of matched) Object.assign(row, data, { updatedAt: new Date() })
        return { count: matched.length }
      },
    },
    doctorProfile: {
      findUnique: async ({ where }) => {
        const doc = doctorProfiles.find((d) => (
          (where.id && d.id === where.id)
          || (where.userId && d.userId === where.userId)
        ))
        return doc ? hydrateDoctor(doc) : null
      },
      findMany: async ({ where } = {}) => doctorProfiles
        .filter((doc) => {
          const user = users.find((u) => u.id === doc.userId)
          const spec = specialties.find((s) => s.id === doc.specialtyId)
          if (where?.specialtyId && doc.specialtyId !== where.specialtyId) return false
          if (where?.isAvailable !== undefined && doc.isAvailable !== where.isAvailable) return false
          if (where?.user?.isActive !== undefined && user?.isActive !== where.user.isActive) return false
          if (where?.specialty?.isActive !== undefined && spec?.isActive !== where.specialty.isActive) return false
          if (where?.schedules?.some?.dayOfWeek !== undefined) {
            const hasDay = schedules.some((s) => s.doctorId === doc.id && s.dayOfWeek === where.schedules.some.dayOfWeek)
            if (!hasDay) return false
          }
          return true
        })
        .map(hydrateDoctor),
      count: async ({ where } = {}) => doctorProfiles.filter((doc) => {
        const user = users.find((u) => u.id === doc.userId)
        const spec = specialties.find((s) => s.id === doc.specialtyId)
        if (where?.isAvailable !== undefined && doc.isAvailable !== where.isAvailable) return false
        if (where?.user?.isActive !== undefined && user?.isActive !== where.user.isActive) return false
        if (where?.specialty?.isActive !== undefined && spec?.isActive !== where.specialty.isActive) return false
        return true
      }).length,
      update: async ({ where, data }) => {
        const found = doctorProfiles.find((d) => d.id === where.id || d.userId === where.userId)
        Object.assign(found, data)
        return hydrateDoctor(found)
      },
    },
    doctorSchedule: {
      findUnique: async ({ where }) => schedules.find((s) => (
        s.doctorId === where.doctorId_dayOfWeek.doctorId
        && s.dayOfWeek === where.doctorId_dayOfWeek.dayOfWeek
      )) ?? null,
      upsert: async ({ where, create, update }) => {
        const existing = schedules.find((s) => s.doctorId === where.doctorId_dayOfWeek.doctorId && s.dayOfWeek === where.doctorId_dayOfWeek.dayOfWeek)
        if (existing) {
          Object.assign(existing, update)
          return existing
        }
        const created = { id: randomUUID(), ...create }
        schedules.push(created)
        return created
      },
    },
    doctorQueueDay: {
      findUnique: async ({ where }) => queueDays.find((q) => (
        q.doctorId === where.doctorId_queueDate.doctorId
        && new Date(q.queueDate).getTime() === new Date(where.doctorId_queueDate.queueDate).getTime()
      )) ?? null,
      upsert: async ({ where, create, update }) => {
        const existing = queueDays.find((q) => (
          q.doctorId === where.doctorId_queueDate.doctorId
          && new Date(q.queueDate).getTime() === new Date(where.doctorId_queueDate.queueDate).getTime()
        ))
        if (existing) {
          if (update.delayBufferMinutes?.increment) {
            existing.delayBufferMinutes += update.delayBufferMinutes.increment
          }
          return existing
        }
        const created = { ...create, updatedAt: new Date() }
        queueDays.push(created)
        return created
      },
    },
    doctorSession: {
      findUnique: async ({ where }) => {
        if (where.id) return doctorSessions.find((s) => s.id === where.id) ?? null
        const k = where.doctorId_sessionDate
        if (!k) return null
        return doctorSessions.find((s) => s.doctorId === k.doctorId && new Date(s.sessionDate).getTime() === new Date(k.sessionDate).getTime()) ?? null
      },
      findMany: async ({ where } = {}) => doctorSessions.filter((s) => matchesWhereClause(s, where)),
      upsert: async ({ where, create, update }) => {
        const k = where.doctorId_sessionDate
        const existing = doctorSessions.find((s) => s.doctorId === k.doctorId && new Date(s.sessionDate).getTime() === new Date(k.sessionDate).getTime())
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() })
          return existing
        }
        const created = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create }
        doctorSessions.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = doctorSessions.find((s) => s.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return found
      },
    },
    dependant: {
      findMany: async ({ where }) => dependants.filter((d) => d.userId === where.userId),
      findFirst: async ({ where }) => dependants.find((d) => d.id === where.id && (!where.userId || d.userId === where.userId)) ?? null,
      findUnique: async ({ where }) => dependants.find((d) => d.id === where.id) ?? null,
      create: async ({ data }) => {
        const created = {
          id: randomUUID(),
          canViewHistory: data.canViewHistory ?? !['Spouse', 'Parent'].includes(data.relationship),
          patientProfileId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        }
        dependants.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = dependants.find((d) => d.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return found
      },
    },
    appointment: {
      findMany: async ({ where, orderBy, take } = {}) => {
        const list = filterAppointments(where).map(hydrateAppointment)
        if (Array.isArray(orderBy)) {
          list.sort((a, b) => (a.queuePosition ?? a.tokenNumber ?? 999999) - (b.queuePosition ?? b.tokenNumber ?? 999999))
        } else if (orderBy && typeof orderBy === 'object') {
          if (orderBy.tokenNumber === 'desc') {
            list.sort((a, b) => (b.tokenNumber ?? 0) - (a.tokenNumber ?? 0))
          } else if (orderBy.tokenNumber === 'asc') {
            list.sort((a, b) => (a.tokenNumber ?? 999999) - (b.tokenNumber ?? 999999))
          }
        }
        return typeof take === 'number' ? list.slice(0, take) : list
      },
      findFirst: async ({ where, orderBy } = {}) => {
        let list = filterAppointments(where)
        if (orderBy?.tokenNumber === 'desc') {
          list = [...list].sort((a, b) => (b.tokenNumber ?? 0) - (a.tokenNumber ?? 0))
        } else if (Array.isArray(orderBy)) {
          list = [...list].sort((a, b) => (
            Number(Boolean(b.isEmergency)) - Number(Boolean(a.isEmergency))
            || new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
            || (a.tokenNumber ?? 999999) - (b.tokenNumber ?? 999999)
          ))
        }
        return list[0] ? hydrateAppointment(list[0]) : null
      },
      findUnique: async ({ where }) => {
        const found = appointments.find((a) => (
          (where.id && a.id === where.id)
          || (where.idempotencyKey && a.idempotencyKey === where.idempotencyKey)
        ))
        return found ? hydrateAppointment(found) : null
      },
      create: async ({ data }) => {
        if (data.idempotencyKey && appointments.some((a) => a.idempotencyKey === data.idempotencyKey)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '7.10.1' })
        }
        const slotConflict = appointments.some((a) => (
          a.doctorId === data.doctorId
          && new Date(a.startTime).getTime() === new Date(data.startTime).getTime()
          && !['CANCELLED', 'NO_SHOW', 'RESCHEDULED'].includes(a.status)
        ))
        if (slotConflict) {
          throw new Prisma.PrismaClientKnownRequestError('Unique slot constraint failed', { code: 'P2002', clientVersion: '7.10.1' })
        }
        const created = {
          id: randomUUID(),
          clinicId: '00000000-0000-4000-8000-000000000099',
          tokenNumber: null,
          queuePosition: null,
          isEmergency: false,
          isUnreservedWalkIn: false,
          source: 'WEB',
          idempotencyKey: null,
          dependantId: null,
          patientProfileId: null,
          doctorSessionId: null,
          disruptionStatus: 'NONE',
          disruptionReason: null,
          rescheduledFromId: null,
          replacedByAppointmentId: null,
          replacesAppointmentId: null,
          skipCount: 0,
          skippedAt: null,
          graceExpiresAt: null,
          requeuedAt: null,
          consultationStartedAt: null,
          completedAt: null,
          etaRangeMin: null,
          etaRangeMax: null,
          holdExpiresAt: null,
          patientGender: null,
          patientAge: null,
          patientMobile: null,
          healthIssue: null,
          vitals: null,
          estimatedStartTime: null,
          delayNotifiedAt: null,
          reminderSentAt: null,
          consultationFeePaise: 200,
          paymentStatus: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        }
        appointments.push(created)
        return hydrateAppointment(created)
      },
      update: async ({ where, data }) => {
        const found = appointments.find((a) => a.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return hydrateAppointment(found)
      },
      updateMany: async ({ where, data }) => {
        const matched = filterAppointments(where)
        for (const row of matched) Object.assign(row, data, { updatedAt: new Date() })
        return { count: matched.length }
      },
      count: async ({ where } = {}) => filterAppointments(where).length,
      groupBy: async ({ by, where }) => {
        const matched = filterAppointments(where)
        const buckets = new Map()
        for (const item of matched) {
          const keyObj = {}
          for (const field of by) keyObj[field] = item[field]
          const key = JSON.stringify(keyObj)
          const entry = buckets.get(key) ?? { ...keyObj, _count: { _all: 0 } }
          entry._count._all += 1
          buckets.set(key, entry)
        }
        return [...buckets.values()]
      },
    },
    medicalHistory: {
      findMany: async ({ where } = {}) => medicalHistories
        .filter((m) => (
          (!where?.patientId || m.patientId === where.patientId)
          && (!where?.doctorId || m.doctorId === where.doctorId)
        ))
        .map((m) => {
          const appt = appointments.find((a) => a.id === m.appointmentId)
          const doc = doctorProfiles.find((d) => d.id === m.doctorId)
          const docUser = doc ? users.find((u) => u.id === doc.userId) : null
          return {
            ...m,
            appointment: appt ? hydrateAppointment(appt) : null,
            doctor: doc ? { user: docUser ? { firstName: docUser.firstName, lastName: docUser.lastName } : null } : null,
          }
        }),
      findUnique: async ({ where }) => medicalHistories.find((m) => m.appointmentId === where.appointmentId || m.id === where.id) ?? null,
      findFirst: async ({ where } = {}) => medicalHistories.find((m) => (
        (!where?.patientId || m.patientId === where.patientId)
        && (!where?.appointmentId?.not || m.appointmentId !== where.appointmentId.not)
      )) ?? null,
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), ...data }
        medicalHistories.push(created)
        return created
      },
      upsert: async ({ where, create, update }) => {
        const existing = medicalHistories.find((m) => m.appointmentId === where.appointmentId)
        if (existing) {
          Object.assign(existing, update)
          return existing
        }
        const created = { id: randomUUID(), createdAt: new Date(), ...create }
        medicalHistories.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const existing = medicalHistories.find((m) => m.id === where.id || m.appointmentId === where.appointmentId)
        Object.assign(existing, data)
        return existing
      },
    },
    notificationOutbox: {
      createMany: async ({ data }) => {
        for (const item of data) {
          if (!outbox.some((o) => o.dedupeKey === item.dedupeKey)) {
            outbox.push({ id: randomUUID(), status: 'PENDING', createdAt: new Date(), ...item })
          }
        }
        return { count: data.length }
      },
    },
    payment: {
      findUnique: async ({ where }) => payments.find((p) => (
        (where.id && p.id === where.id)
        || (where.idempotencyKey && p.idempotencyKey === where.idempotencyKey)
        || (where.providerOrderId && p.providerOrderId === where.providerOrderId)
        || (where.providerPaymentId && p.providerPaymentId === where.providerPaymentId)
      )) ?? null,
      findFirst: async ({ where } = {}) => payments.find((p) => (
        (!where?.appointmentId || p.appointmentId === where.appointmentId)
        && (!where?.clinicId || p.clinicId === where.clinicId)
        && (!where?.id?.not || p.id !== where.id.not)
        && (!where?.status?.in || where.status.in.includes(p.status))
        && (!where?.OR || where.OR.some((clause) => (
          (clause.transactionId && p.transactionId === clause.transactionId)
          || (clause.providerPaymentId && p.providerPaymentId === clause.providerPaymentId)
        )))
      )) ?? null,
      findMany: async ({ where } = {}) => payments.filter((p) => (
        (!where?.appointmentId || (Array.isArray(where.appointmentId?.in)
          ? where.appointmentId.in.includes(p.appointmentId)
          : p.appointmentId === where.appointmentId))
        && (!where?.userId || p.userId === where.userId)
        && (!where?.clinicId || p.clinicId === where.clinicId)
        && (!where?.status || (typeof where.status === 'string' ? p.status === where.status : where.status.in?.includes(p.status)))
        && (!where?.createdAt || matchesDateFilter(p.createdAt, where.createdAt))
      )).map((p) => ({
        ...p,
        appointment: appointments.find((a) => a.id === p.appointmentId) ?? null,
      })),
      create: async ({ data }) => {
        const created = {
          id: randomUUID(),
          clinicId: '00000000-0000-4000-8000-000000000099',
          providerPaymentId: null,
          failureReason: null,
          lastReconciledAt: null,
          receiptNumber: null,
          waiverReason: null,
          cashierUserId: null,
          capturedAt: null,
          refundedAt: null,
          mismatchReason: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        }
        payments.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = payments.find((p) => p.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return found
      },
      updateMany: async ({ where, data }) => {
        const matched = payments.filter((p) => matchesWhereClause(p, where))
        for (const row of matched) Object.assign(row, data, { updatedAt: new Date() })
        return { count: matched.length }
      },
    },
    appointmentStateEvent: {
      findMany: async ({ where } = {}) => stateEvents.filter((e) => !where?.appointmentId || e.appointmentId === where.appointmentId),
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), ...data }
        stateEvents.push(created)
        return created
      },
    },
    refundRequest: {
      findUnique: async ({ where }) => {
        const found = refundRequests.find((r) => (where.id && r.id === where.id) || (where.idempotencyKey && r.idempotencyKey === where.idempotencyKey))
        if (!found) return null
        const appt = appointments.find((a) => a.id === found.appointmentId) ?? null
        return {
          ...found,
          payment: payments.find((p) => p.id === found.paymentId) ?? null,
          appointment: appt ? hydrateAppointment(appt) : null,
          patient: appt ? users.find((u) => u.id === appt.patientId) ?? null : null,
        }
      },
      findFirst: async ({ where } = {}) => refundRequests.find((r) => matchesWhereClause(r, where)) ?? null,
      findMany: async ({ where } = {}) => refundRequests.filter((r) => matchesWhereClause(r, where)).map((r) => ({
        ...r,
        appointment: appointments.find((a) => a.id === r.appointmentId) ?? null,
        payment: payments.find((p) => p.id === r.paymentId) ?? null,
      })),
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data }
        refundRequests.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = refundRequests.find((r) => r.id === where.id)
        Object.assign(found, data, { updatedAt: new Date() })
        return found
      },
    },
    consentRecord: {
      findMany: async ({ where } = {}) => consentRecords.filter((c) => matchesWhereClause(c, where)),
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), ...data }
        consentRecords.push(created)
        return created
      },
    },
    clinicAuditLog: {
      findMany: async ({ where, take } = {}) => {
        const list = auditLogs.filter((l) => matchesWhereClause(l, where)).slice().reverse()
        return typeof take === 'number' ? list.slice(0, take) : list
      },
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), ...data }
        auditLogs.push(created)
        return created
      },
    },
    offlineOutageBatch: {
      findUnique: async ({ where }) => outageBatches.find((b) => (
        (where.id && b.id === where.id)
        || (where.localTempRef && b.localTempRef === where.localTempRef)
        || (where.idempotencyKey && b.idempotencyKey === where.idempotencyKey)
      )) ?? null,
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), ...data }
        outageBatches.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = outageBatches.find((b) => b.id === where.id)
        Object.assign(found, data)
        return found
      },
    },
    helpDeskTicket: {
      findMany: async () => [...helpDeskTickets],
      findUnique: async ({ where }) => helpDeskTickets.find((t) => t.id === where.id) ?? null,
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), resolvedAt: null, resolvedByUserId: null, ...data }
        helpDeskTickets.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = helpDeskTickets.find((t) => t.id === where.id)
        Object.assign(found, data)
        return found
      },
      count: async ({ where } = {}) => helpDeskTickets.filter((t) => !where?.status || t.status === where.status).length,
    },
    passwordResetRequest: {
      findMany: async ({ where } = {}) => resetRequests
        .filter((r) => !where?.status || r.status === where.status)
        .map((r) => {
          const u = users.find((entry) => entry.id === r.userId)
          const doc = u ? doctorProfiles.find((d) => d.userId === u.id) : null
          const spec = doc ? specialties.find((s) => s.id === doc.specialtyId) : null
          return {
            ...r,
            user: u ? { ...u, doctorProfile: doc ? { specialty: spec ? { name: spec.name } : null } : null } : null,
          }
        }),
      findUnique: async ({ where }) => resetRequests.find((r) => r.id === where.id) ?? null,
      create: async ({ data }) => {
        const created = { id: randomUUID(), createdAt: new Date(), resolvedAt: null, resolvedByUserId: null, ...data }
        resetRequests.push(created)
        return created
      },
      update: async ({ where, data }) => {
        const found = resetRequests.find((r) => r.id === where.id)
        Object.assign(found, data)
        return found
      },
      updateMany: async ({ where, data }) => {
        const matched = resetRequests.filter((r) => (!where?.userId || r.userId === where.userId) && (!where?.status || r.status === where.status))
        for (const r of matched) Object.assign(r, data)
        return { count: matched.length }
      },
      count: async ({ where } = {}) => resetRequests.filter((r) => !where?.status || r.status === where.status).length,
    },
    whatsAppBookingSession: {
      findUnique: async ({ where }) => whatsappSessions.get(where.phone) ?? null,
      upsert: async ({ where, create, update }) => {
        const next = whatsappSessions.has(where.phone)
          ? { ...whatsappSessions.get(where.phone), ...update }
          : { ...create }
        whatsappSessions.set(where.phone, next)
        return next
      },
      update: async ({ where, data }) => {
        const next = { ...whatsappSessions.get(where.phone), ...data }
        whatsappSessions.set(where.phone, next)
        return next
      },
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const [phone, sess] of whatsappSessions.entries()) {
          if (sess.phone === where.phone && (!where.step || sess.step === where.step)) {
            whatsappSessions.set(phone, { ...sess, ...data })
            count += 1
          }
        }
        return { count }
      },
      deleteMany: async ({ where }) => {
        whatsappSessions.delete(where.phone)
        return { count: 1 }
      },
    },
    $queryRaw: async () => [{ id: doctorProfiles[0]?.id ?? 'ok' }],
    $transaction: async (callback) => {
      const next = txChain.then(() => callback(prisma))
      txChain = next.catch(() => undefined)
      return next
    },
  }

  return prisma
}

if (process.env.SKIP_WORKFLOW_TEST !== '1') {
  test('Full end-to-end Doctor and Patient workflows share live data across portals and APIs', async () => {
    const prisma = createStatefulClinicPrisma()
    const adminPasswordHash = await bcrypt.hash('AdminPassword123!', 10)
    prisma.users.push({
      id: '468a226a-555a-4789-b2f1-723f85fb6f72',
      email: 'admin@clinic.com',
      username: 'admin@svt',
      passwordHash: adminPasswordHash,
      firstName: 'Clinic',
      lastName: 'Administrator',
      role: 'ADMIN',
      isActive: true,
      whatsappConsent: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const server = createApp(prisma).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseUrl = `http://127.0.0.1:${server.address().port}`

    try {
      // 1. Admin logs in and creates Doctor with default Mon-Sat schedules
      const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@svt', password: 'AdminPassword123!' }),
      })
      assert.equal(adminLoginRes.status, 200)
      const adminCookie = adminLoginRes.headers.get('set-cookie').split(';')[0]

      const specialtyId = prisma.specialties[0].id
      const createDocRes = await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'dr.priya@example.test',
          password: 'DoctorPassword123!',
          firstName: 'Priya',
          lastName: 'Nair',
          phone: '+919876500001',
          role: 'DOCTOR',
          specialtyId,
        }),
      })
      assert.equal(createDocRes.status, 201)
      const docId = (await createDocRes.json()).user.doctorProfile.id

      // 2. Patient registers, adds Family Dependant, fetches slots, books OP, initiates & verifies UPI payment
      const patRegRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ravi.patient@example.test',
          password: 'PatientPassword123!',
          firstName: 'Ravi',
          lastName: 'Kumar',
          phone: '+919876500002',
          whatsappConsent: true,
        }),
      })
      assert.equal(patRegRes.status, 201)
      const patCookie = patRegRes.headers.get('set-cookie').split(';')[0]

      const depRes = await fetch(`${baseUrl}/api/dependants`, {
        method: 'POST',
        headers: { Cookie: patCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullName: 'Aarav Kumar', relationship: 'Son', gender: 'Male', age: 7 }),
      })
      assert.equal(depRes.status, 201)
      const depId = (await depRes.json()).dependant.id

      // Find next open weekday (Mon-Sat) starting tomorrow
      let targetDate = ''
      let targetSlots = []
      for (let offset = 1; offset <= 7; offset += 1) {
        const candidate = getClinicDateKey(new Date(Date.now() + offset * 86_400_000), 'UTC')
        const slotsRes = await fetch(`${baseUrl}/api/slots?specialtyId=${specialtyId}&date=${candidate}`, {
          headers: { Cookie: patCookie },
        })
        const slotsData = await slotsRes.json()
        const docSlotEntry = slotsData.doctors.find((d) => d.doctorId === docId)
        if (docSlotEntry?.availableSlots?.length >= 2) {
          targetDate = candidate
          targetSlots = docSlotEntry.availableSlots
          break
        }
      }
      assert.ok(targetDate && targetSlots.length >= 2, 'Expected open weekday slots for newly onboarded doctor')

      const bookRes = await fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { Cookie: patCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          specialtyId,
          doctorId: docId,
          appointmentDate: targetDate,
          startTime: targetSlots[0].startTime,
          dependantId: depId,
        }),
      })
      assert.equal(bookRes.status, 201)
      const bookPayload = await bookRes.json()
      const bookedId = bookPayload.appointment.id
      assert.match(bookPayload.payment?.paymentLinkUrl || '', /\/pay\//)
      assert.equal(bookPayload.payment?.upiIntentUrl || '', '')
      assert.equal(bookPayload.payment?.amountPaise, 200)

      // Calling initiate idempotently reuses the auto-initiated UPI payment without duplicating it
      const payInitRes = await fetch(`${baseUrl}/api/payments/initiate`, {
        method: 'POST',
        headers: { Cookie: patCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ appointmentId: bookedId }),
      })
      assert.equal(payInitRes.status, 200)
      const payInitJson = await payInitRes.json()
      assert.equal(payInitJson.reused, true)
      const payOrder = payInitJson.payment
      assert.equal(payOrder.upiIntentUrl, '')
      assert.match(payOrder.paymentLinkUrl, /\/pay\//)

      const webhookBody = JSON.stringify({
        event: 'payment_link.paid',
        payload: {
          payment_link: { entity: { id: payOrder.providerOrderId, reference_id: bookedId } },
          payment: { entity: { id: 'pay_e2e_1001', order_id: payOrder.providerOrderId } },
        },
      })
      const webhookRes = await fetch(`${baseUrl}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.RAZORPAY_WEBHOOK_SECRET
            ? { 'X-Razorpay-Signature': createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(webhookBody).digest('hex') }
            : {}),
        },
        body: webhookBody,
      })
      assert.equal(webhookRes.status, 200)

      // Reschedule to 2nd open slot
      const rescheduleRes = await fetch(`${baseUrl}/api/appointments/${bookedId}/reschedule`, {
        method: 'POST',
        headers: { Cookie: patCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          specialtyId,
          doctorId: docId,
          appointmentDate: targetDate,
          startTime: targetSlots[1].startTime,
        }),
      })
      assert.equal(rescheduleRes.status, 200)

      // 3. Doctor logs in, checks profile, toggles availability, sees patient upcoming OP + completes consultation
      const docLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'dr.priya@example.test', password: 'DoctorPassword123!' }),
      })
      assert.equal(docLoginRes.status, 200)
      const docCookie = docLoginRes.headers.get('set-cookie').split(';')[0]

      const docMeRes = await fetch(`${baseUrl}/api/doctors/me`, { headers: { Cookie: docCookie } })
      assert.equal(docMeRes.status, 200)
      assert.equal((await docMeRes.json()).doctor.schedules.length, 6)

      // Seed a today appointment so Doctor can test Call Next Patient + Consultation Save + CSV Export
      const todayKey = getClinicDateKey(new Date(), 'UTC')
      prisma.appointments.push({
        id: randomUUID(),
        patientId: prisma.users.find((u) => u.email === 'ravi.patient@example.test').id,
        doctorId: docId,
        specialtyId,
        appointmentDate: new Date(`${todayKey}T00:00:00.000Z`),
        startTime: new Date(),
        endTime: new Date(Date.now() + 15 * 60_000),
        status: 'CONFIRMED',
        isEmergency: true,
        tokenNumber: 1,
        dependantId: depId,
        patientGender: 'Male',
        patientAge: 7,
        patientMobile: '+919876500002',
        healthIssue: 'High fever',
        vitals: 'Temp 102.5F',
        estimatedStartTime: null,
        delayNotifiedAt: null,
        reminderSentAt: null,
        consultationFeePaise: 0,
        paymentStatus: 'CAPTURED',
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      const docQueueRes = await fetch(`${baseUrl}/api/queue/today`, { headers: { Cookie: docCookie } })
      assert.equal(docQueueRes.status, 200)
      const docQueueData = await docQueueRes.json()
      assert.equal(docQueueData.queue.length, 1)
      assert.equal(docQueueData.upcomingQueue.length, 1)
      assert.equal(docQueueData.queue[0].isEmergency, true)
      assert.equal(docQueueData.queue[0].dependant.fullName, 'Aarav Kumar')
      const todayApptId = docQueueData.queue[0].id

      const callNextRes = await fetch(`${baseUrl}/api/doctor/call-next`, {
        method: 'POST',
        headers: { Cookie: docCookie },
      })
      assert.equal(callNextRes.status, 200)
      assert.equal((await callNextRes.json()).appointment.status, 'IN_QUEUE')

      const startConsultRes = await fetch(`${baseUrl}/api/appointments/${todayApptId}/status`, {
        method: 'PATCH',
        headers: { Cookie: docCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'IN_CONSULTATION' }),
      })
      assert.equal(startConsultRes.status, 200)

      const saveRecordRes = await fetch(`${baseUrl}/api/doctor/records`, {
        method: 'POST',
        headers: { Cookie: docCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appointmentId: todayApptId,
          symptoms: 'High fever and body ache',
          diagnosis: 'Viral pyrexia',
          prescriptions: 'Paracetamol syrup 5ml TID',
          notes: 'Monitor fever for 48 hours',
        }),
      })
      assert.equal(saveRecordRes.status, 201)
      assert.equal((await saveRecordRes.json()).appointment.status, 'COMPLETED')

      // 4. Verify Patient receives synced medicalHistory & paymentStatus, and Doctor CSV export includes emergency/dependant/Rx
      const patApptsRes = await fetch(`${baseUrl}/api/appointments`, { headers: { Cookie: patCookie } })
      assert.equal(patApptsRes.status, 200)
      const patAppts = (await patApptsRes.json()).appointments
      const completedForPatient = patAppts.find((a) => a.id === todayApptId)
      assert.equal(completedForPatient.medicalHistory.diagnosis, 'Viral pyrexia')
      assert.equal(completedForPatient.medicalHistory.prescriptions, 'Paracetamol syrup 5ml TID')
      assert.equal(patAppts.find((a) => a.id === bookedId).paymentStatus, 'CAPTURED')

      const exportRes = await fetch(`${baseUrl}/api/doctor/export`, { headers: { Cookie: docCookie } })
      assert.equal(exportRes.status, 200)
      const csvText = await exportRes.text()
      assert.match(csvText, /Aarav Kumar/)
      assert.match(csvText, /Viral pyrexia/)
      assert.match(csvText, /Temp 102\.5F/)
    } finally {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })
}
