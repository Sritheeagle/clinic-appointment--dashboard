-- Store WhatsApp intake fields on appointments and multi-step conversation state.
ALTER TABLE "clinic_appointments"
  ADD COLUMN IF NOT EXISTS "patient_age" SMALLINT,
  ADD COLUMN IF NOT EXISTS "patient_mobile" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "health_issue" TEXT;

CREATE TABLE IF NOT EXISTS "clinic_whatsapp_sessions" (
  "phone" VARCHAR(20) NOT NULL,
  "step" VARCHAR(40) NOT NULL,
  "doctor_id" UUID NOT NULL,
  "appointment_date" VARCHAR(10) NOT NULL,
  "appointment_time" VARCHAR(5) NOT NULL,
  "patient_name" VARCHAR(160),
  "patient_age" SMALLINT,
  "patient_mobile" VARCHAR(20),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "clinic_whatsapp_sessions_pkey" PRIMARY KEY ("phone")
);
