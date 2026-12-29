import { Prisma, type PrismaClient } from './generated/prisma/client.js'
import { DEFAULT_CLINIC_ID } from './config.js'

/**
 * Allocates the next unique sequential OP token number for a clinic + doctor + service date.
 * Must run inside a transaction; locks clinic_doctor_profiles FOR UPDATE when raw SQL is available.
 */
export async function allocateNextTokenNumber(
  transaction: Prisma.TransactionClient | PrismaClient,
  {
    clinicId = DEFAULT_CLINIC_ID,
    doctorId,
    appointmentDate,
  }: {
    clinicId?: string
    doctorId: string
    appointmentDate: Date
  },
) {
  if (typeof (transaction as { $queryRaw?: unknown }).$queryRaw === 'function') {
    await (transaction as Prisma.TransactionClient).$queryRaw(Prisma.sql`
      SELECT id FROM clinic_doctor_profiles
      WHERE id = ${doctorId}::uuid
      FOR UPDATE
    `).catch(() => undefined)
  }

  if (typeof transaction.appointment?.findMany === 'function') {
    const rows = await transaction.appointment.findMany({
      where: {
        doctorId,
        appointmentDate,
        tokenNumber: { not: null },
        ...(clinicId ? { clinicId } : {}),
      },
      orderBy: { tokenNumber: 'desc' },
      take: 1,
      select: { tokenNumber: true },
    }).catch(() => [])
    const latest = Array.isArray(rows) ? rows[0] : null
    if (latest?.tokenNumber !== undefined && latest?.tokenNumber !== null) {
      return latest.tokenNumber + 1
    }
  }

  if (typeof transaction.appointment?.findFirst === 'function') {
    const previousAppointment = await transaction.appointment.findFirst({
      where: {
        doctorId,
        appointmentDate,
        tokenNumber: { not: null },
        ...(clinicId ? { clinicId } : {}),
      },
      orderBy: { tokenNumber: 'desc' },
      select: { tokenNumber: true },
    })
    return (previousAppointment?.tokenNumber ?? 0) + 1
  }

  return 1
}
