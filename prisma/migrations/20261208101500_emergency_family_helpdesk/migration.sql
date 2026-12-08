-- Dependants table, Emergency OP priority flag/vitals, Help Desk tickets, and expanded WhatsApp session state.
CREATE TABLE IF NOT EXISTS "clinic_dependants" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "full_name" VARCHAR(160) NOT NULL,
  "age" SMALLINT,
  "gender" VARCHAR(30),
  "relationship" VARCHAR(50) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "clinic_dependants_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "clinic_dependants_user_id_idx" ON "clinic_dependants"("user_id");

DO $$ BEGIN
  ALTER TABLE "clinic_dependants"
    ADD CONSTRAINT "clinic_dependants_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "clinic_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "clinic_appointments"
  ADD COLUMN IF NOT EXISTS "is_emergency" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "dependant_id" UUID,
  ADD COLUMN IF NOT EXISTS "vitals" TEXT;

CREATE INDEX IF NOT EXISTS "clinic_appointments_doctor_id_appointment_date_is_emergency_start_time_token_number_idx"
  ON "clinic_appointments"("doctor_id", "appointment_date", "is_emergency", "start_time", "token_number");

DO $$ BEGIN
  ALTER TABLE "clinic_appointments"
    ADD CONSTRAINT "clinic_appointments_dependant_id_fkey"
    FOREIGN KEY ("dependant_id") REFERENCES "clinic_dependants"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "clinic_whatsapp_sessions"
  ALTER COLUMN "doctor_id" DROP NOT NULL,
  ALTER COLUMN "appointment_date" DROP NOT NULL,
  ALTER COLUMN "appointment_time" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "is_emergency" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "dependant_id" UUID,
  ADD COLUMN IF NOT EXISTS "pending_relationship" VARCHAR(50),
  ADD COLUMN IF NOT EXISTS "pending_vitals" TEXT;

CREATE TABLE IF NOT EXISTS "clinic_help_desk_tickets" (
  "id" UUID NOT NULL,
  "user_id" UUID,
  "phone" VARCHAR(20) NOT NULL,
  "patient_name" VARCHAR(160),
  "last_message" TEXT,
  "bot_step" VARCHAR(40),
  "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMPTZ(3),
  "resolved_by_user_id" UUID,

  CONSTRAINT "clinic_help_desk_tickets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "clinic_help_desk_tickets_status_created_at_idx" ON "clinic_help_desk_tickets"("status", "created_at");
CREATE INDEX IF NOT EXISTS "clinic_help_desk_tickets_phone_status_idx" ON "clinic_help_desk_tickets"("phone", "status");

DO $$ BEGIN
  ALTER TABLE "clinic_help_desk_tickets"
    ADD CONSTRAINT "clinic_help_desk_tickets_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "clinic_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
