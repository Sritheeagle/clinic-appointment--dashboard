-- Add PaymentStatus enum, APPOINTMENT_REMINDER notification type, appointment reminder/fee tracking, and clinic_payments table
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'APPOINTMENT_REMINDER';

CREATE TYPE "PaymentStatus" AS ENUM ('CREATED', 'PENDING', 'CAPTURED', 'FAILED', 'EXPIRED');

ALTER TABLE "clinic_appointments"
  ADD COLUMN IF NOT EXISTS "reminder_sent_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "consultation_fee_paise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "payment_status" "PaymentStatus";

CREATE TABLE IF NOT EXISTS "clinic_payments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "appointment_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "provider" VARCHAR(30) NOT NULL DEFAULT 'RAZORPAY',
  "idempotency_key" VARCHAR(128) NOT NULL,
  "provider_order_id" VARCHAR(128),
  "provider_payment_id" VARCHAR(128),
  "amount_paise" INTEGER NOT NULL,
  "currency" VARCHAR(8) NOT NULL DEFAULT 'INR',
  "payment_link_url" VARCHAR(500),
  "upi_intent_url" VARCHAR(500),
  "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "failure_reason" VARCHAR(300),
  "last_reconciled_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "clinic_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_payments_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "clinic_appointments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "clinic_payments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "clinic_users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_payments_idempotency_key_key" ON "clinic_payments"("idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "clinic_payments_provider_order_id_key" ON "clinic_payments"("provider_order_id");
CREATE UNIQUE INDEX IF NOT EXISTS "clinic_payments_provider_payment_id_key" ON "clinic_payments"("provider_payment_id");
CREATE INDEX IF NOT EXISTS "clinic_payments_status_created_at_idx" ON "clinic_payments"("status", "created_at");
CREATE INDEX IF NOT EXISTS "clinic_payments_appointment_id_status_idx" ON "clinic_payments"("appointment_id", "status");
