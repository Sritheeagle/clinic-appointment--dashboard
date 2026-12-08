-- Add explicit transaction_id and payment_method columns to clinic_payments
ALTER TABLE "clinic_payments"
  ADD COLUMN IF NOT EXISTS "transaction_id" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "payment_method" VARCHAR(40) NOT NULL DEFAULT 'UPI';

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_payments_transaction_id_key" ON "clinic_payments"("transaction_id");
