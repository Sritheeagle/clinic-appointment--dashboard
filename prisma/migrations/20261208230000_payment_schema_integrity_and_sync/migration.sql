-- Upgrade clinic_payments schema with capture/WhatsApp audit columns, enforce one CAPTURED payment per appointment,
-- remove legacy merchant upi:// intents, expire stale cancelled pending rows, and sync appointment.payment_status.

ALTER TABLE "clinic_payments"
  ADD COLUMN IF NOT EXISTS "paid_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "verified_source" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "whatsapp_receipt_sent_at" TIMESTAMPTZ(3);

CREATE INDEX IF NOT EXISTS "clinic_appointments_payment_status_status_idx"
  ON "clinic_appointments"("payment_status", "status");

UPDATE "clinic_payments"
SET "upi_intent_url" = NULL
WHERE "upi_intent_url" IS NOT NULL AND "upi_intent_url" <> '';

UPDATE "clinic_payments"
SET
  "paid_at" = COALESCE("paid_at", "last_reconciled_at", "updated_at", "created_at"),
  "verified_source" = COALESCE(
    "verified_source",
    CASE
      WHEN "provider" = 'CLINIC_DESK' THEN 'CLINIC_DESK'
      WHEN "provider_payment_id" LIKE 'pay\_%' THEN 'RAZORPAY'
      WHEN "provider_payment_id" IS NOT NULL THEN 'LEGACY_VERIFIED'
      ELSE 'MIGRATION_SYNC'
    END
  )
WHERE "status" = 'CAPTURED';

UPDATE "clinic_payments" AS p
SET
  "status" = 'EXPIRED',
  "failure_reason" = COALESCE(p."failure_reason", 'Appointment cancelled or expired')
FROM "clinic_appointments" AS a
WHERE p."appointment_id" = a."id"
  AND a."status" IN ('CANCELLED', 'NO_SHOW')
  AND p."status" IN ('CREATED', 'PENDING');

WITH ranked_captured AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "appointment_id"
      ORDER BY
        CASE WHEN "provider_payment_id" IS NOT NULL THEN 0 ELSE 1 END,
        COALESCE("paid_at", "updated_at", "created_at") DESC,
        "id" DESC
    ) AS rn
  FROM "clinic_payments"
  WHERE "status" = 'CAPTURED'
)
UPDATE "clinic_payments" AS p
SET
  "status" = 'EXPIRED',
  "failure_reason" = COALESCE(p."failure_reason", 'Superseded duplicate captured row during schema sync')
FROM ranked_captured rc
WHERE p."id" = rc."id"
  AND rc.rn > 1;

UPDATE "clinic_payments" AS p
SET
  "status" = 'EXPIRED',
  "failure_reason" = COALESCE(p."failure_reason", 'Superseded by captured payment')
WHERE p."status" IN ('CREATED', 'PENDING')
  AND EXISTS (
    SELECT 1 FROM "clinic_payments" AS cap
    WHERE cap."appointment_id" = p."appointment_id"
      AND cap."status" = 'CAPTURED'
      AND cap."id" <> p."id"
  );

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_payments_one_captured_per_appointment_idx"
  ON "clinic_payments"("appointment_id")
  WHERE "status" = 'CAPTURED';

WITH effective_payment AS (
  SELECT DISTINCT ON ("appointment_id")
    "appointment_id",
    "status",
    "amount_paise"
  FROM "clinic_payments"
  ORDER BY
    "appointment_id",
    CASE WHEN "status" = 'CAPTURED' THEN 0 WHEN "status" = 'PENDING' THEN 1 ELSE 2 END,
    "created_at" DESC
)
UPDATE "clinic_appointments" AS a
SET
  "payment_status" = ep."status",
  "consultation_fee_paise" = CASE
    WHEN a."consultation_fee_paise" > 0 THEN a."consultation_fee_paise"
    ELSE ep."amount_paise"
  END
FROM effective_payment ep
WHERE a."id" = ep."appointment_id"
  AND a."payment_status" IS DISTINCT FROM ep."status";
