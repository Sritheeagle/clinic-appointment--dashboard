import type { PrismaClient } from './generated/prisma/client.js'

export type PaymentSchemaReport = {
  ok: boolean
  table: string
  requiredColumns: string[]
  presentColumns: string[]
  missingColumns: string[]
  foreignKeys: Array<{
    column: string
    referencesTable: string
    referencesColumn: string
    verified: boolean
    constraintName: string | null
  }>
  errors: string[]
}

const requiredPaymentColumns = [
  'id',
  'transaction_id',
  'user_id',
  'appointment_id',
  'provider',
  'idempotency_key',
  'provider_order_id',
  'provider_payment_id',
  'amount_paise',
  'currency',
  'payment_method',
  'status',
  'paid_at',
  'verified_source',
  'whatsapp_receipt_sent_at',
  'last_reconciled_at',
  'created_at',
  'updated_at',
]

const expectedForeignKeys = [
  { column: 'appointment_id', referencesTable: 'clinic_appointments', referencesColumn: 'id' },
  { column: 'user_id', referencesTable: 'clinic_users', referencesColumn: 'id' },
]

export async function verifyPaymentsSchemaAndForeignKeys(prisma: PrismaClient): Promise<PaymentSchemaReport> {
  const errors: string[] = []

  try {
    const columnRows = await prisma.$queryRaw<Array<{ column_name?: string }>>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'clinic_payments'
    `

    const presentColumns = columnRows
      .map((row) => row.column_name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)

    const missingColumns = requiredPaymentColumns.filter((col) => !presentColumns.includes(col))
    if (missingColumns.length > 0) {
      errors.push(`Missing required columns in clinic_payments: ${missingColumns.join(', ')}`)
    }

    const fkRows = await prisma.$queryRaw<Array<{
      constraint_name?: string
      column_name?: string
      foreign_table_name?: string
      foreign_column_name?: string
    }>>`
      SELECT
        tc.constraint_name,
        kcu.column_name,
        ccu.table_name AS foreign_table_name,
        ccu.column_name AS foreign_column_name
      FROM information_schema.table_constraints AS tc
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND tc.table_name = 'clinic_payments'
    `

    const foreignKeys = expectedForeignKeys.map((expected) => {
      const matched = fkRows.find((row) => (
        row.column_name === expected.column
        && row.foreign_table_name === expected.referencesTable
        && row.foreign_column_name === expected.referencesColumn
      ))
      if (!matched) {
        errors.push(
          `Missing foreign key: clinic_payments.${expected.column} -> ${expected.referencesTable}.${expected.referencesColumn}`,
        )
      }
      return {
        ...expected,
        verified: Boolean(matched),
        constraintName: matched?.constraint_name ?? null,
      }
    })

    return {
      ok: errors.length === 0,
      table: 'clinic_payments',
      requiredColumns: requiredPaymentColumns,
      presentColumns,
      missingColumns,
      foreignKeys,
      errors,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    errors.push(`Database schema verification query failed: ${message}`)
    return {
      ok: false,
      table: 'clinic_payments',
      requiredColumns: requiredPaymentColumns,
      presentColumns: [],
      missingColumns: [...requiredPaymentColumns],
      foreignKeys: expectedForeignKeys.map((expected) => ({
        ...expected,
        verified: false,
        constraintName: null,
      })),
      errors,
    }
  }
}
