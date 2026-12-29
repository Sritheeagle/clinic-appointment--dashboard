-- Clinic Platform v2 Reliability, Tenancy, Attendance, Refunds, Caregiver Isolation & Audit Migration

-- 1. Extend existing enums & create new enums safely
ALTER TYPE "AppointmentStatus" ADD VALUE IF NOT EXISTS 'SKIPPED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'DOCTOR_CANCELLED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'REFUND_UPDATE';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'DISRUPTION_CHOICE';
ALTER TYPE "NotificationStatus" ADD VALUE IF NOT EXISTS 'SKIPPED_NO_CONSENT';

ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'CASH_COLLECTED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PAY_AT_CLINIC';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'WAIVED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'REFUND_PENDING';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'REFUNDED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'MISMATCH_REVIEW';

DO $$ BEGIN
  CREATE TYPE "BookingSource" AS ENUM ('WEB', 'WHATSAPP', 'PHONE', 'WALKIN');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "DoctorSessionStatus" AS ENUM ('NOT_STARTED', 'ONLINE', 'PAUSED', 'OFFLINE', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "DisruptionStatus" AS ENUM ('DOCTOR_CANCELLED', 'PATIENT_RESCHEDULED', 'REFUND_REQUESTED', 'REFUNDED', 'STAFF_RESOLVED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'APPROVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. Clinic tenant & policy table (seeded with default Carepoint Clinic row for seamless backfill)
CREATE TABLE IF NOT EXISTS "clinic_clinics" (
  "id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "slug" VARCHAR(60) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "tagline" VARCHAR(200),
  "accent_color" VARCHAR(20) NOT NULL DEFAULT '#166534',
  "time_zone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  "grace_period_minutes" SMALLINT NOT NULL DEFAULT 10,
  "max_requeue_count" SMALLINT NOT NULL DEFAULT 2,
  "reservation_hold_minutes" SMALLINT NOT NULL DEFAULT 15,
  "consultation_fee_paise" INTEGER NOT NULL DEFAULT 200,
  "emergency_fee_paise" INTEGER NOT NULL DEFAULT 500,
  "require_payment_before_confirm" BOOLEAN NOT NULL DEFAULT true,
  "allow_walk_in_at_clinic_pay" BOOLEAN NOT NULL DEFAULT true,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_clinics_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_clinics_slug_key" ON "clinic_clinics"("slug");

INSERT INTO "clinic_clinics" ("id", "slug", "name", "tagline")
VALUES (
  '00000000-0000-4000-8000-000000000099',
  'carepoint',
  'Carepoint Clinic',
  'SriVoraTech Outpatient Queue & Booking'
)
ON CONFLICT ("id") DO NOTHING;

-- 3. Extend clinic_users with tenancy, consent withdrawal, retention, MFA
ALTER TABLE "clinic_users"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  ADD COLUMN IF NOT EXISTS "consent_withdrawn_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "retention_expires_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "mfa_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "mfa_secret_enc" VARCHAR(255);

DO $$ BEGIN
  ALTER TABLE "clinic_users" ADD CONSTRAINT "clinic_users_clinic_id_fkey"
    FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "clinic_users_clinic_id_role_is_active_idx" ON "clinic_users"("clinic_id", "role", "is_active");

-- 4. Patient profiles & Caregiver authorizations (shared phone is contact only, never identity merge)
CREATE TABLE IF NOT EXISTS "clinic_patient_profiles" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "account_user_id" UUID,
  "full_name" VARCHAR(160) NOT NULL,
  "contact_phone" VARCHAR(20),
  "gender" VARCHAR(30),
  "age" SMALLINT,
  "is_adult" BOOLEAN NOT NULL DEFAULT true,
  "notes" VARCHAR(500),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_patient_profiles_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_patient_profiles_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "clinic_patient_profiles_account_user_id_fkey" FOREIGN KEY ("account_user_id") REFERENCES "clinic_users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_patient_profiles_account_user_id_key" ON "clinic_patient_profiles"("account_user_id");
CREATE INDEX IF NOT EXISTS "clinic_patient_profiles_clinic_id_contact_phone_idx" ON "clinic_patient_profiles"("clinic_id", "contact_phone");

CREATE TABLE IF NOT EXISTS "clinic_caregiver_authorizations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "caregiver_user_id" UUID NOT NULL,
  "patient_profile_id" UUID NOT NULL,
  "relationship" VARCHAR(50) NOT NULL,
  "is_adult_consent" BOOLEAN NOT NULL DEFAULT false,
  "can_book" BOOLEAN NOT NULL DEFAULT true,
  "can_view_history" BOOLEAN NOT NULL DEFAULT false,
  "can_manage_refund" BOOLEAN NOT NULL DEFAULT false,
  "revoked_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_caregiver_authorizations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_caregiver_authorizations_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "clinic_caregiver_authorizations_caregiver_user_id_fkey" FOREIGN KEY ("caregiver_user_id") REFERENCES "clinic_users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "clinic_caregiver_authorizations_patient_profile_id_fkey" FOREIGN KEY ("patient_profile_id") REFERENCES "clinic_patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_caregiver_authorizations_caregiver_user_id_patient_profile_id_key"
  ON "clinic_caregiver_authorizations"("caregiver_user_id", "patient_profile_id");
CREATE INDEX IF NOT EXISTS "clinic_caregiver_authorizations_clinic_id_caregiver_user_id_revoked_at_idx"
  ON "clinic_caregiver_authorizations"("clinic_id", "caregiver_user_id", "revoked_at");

-- 5. Extend dependants, specialties, doctors
ALTER TABLE "clinic_dependants"
  ADD COLUMN IF NOT EXISTS "patient_profile_id" UUID,
  ADD COLUMN IF NOT EXISTS "can_view_history" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "is_adult_verified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "revoked_at" TIMESTAMPTZ(3);

ALTER TABLE "clinic_specialties"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099';
CREATE INDEX IF NOT EXISTS "clinic_specialties_clinic_id_is_active_idx" ON "clinic_specialties"("clinic_id", "is_active");

ALTER TABLE "clinic_doctor_profiles"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099';
CREATE INDEX IF NOT EXISTS "clinic_doctor_profiles_clinic_id_specialty_id_is_available_idx"
  ON "clinic_doctor_profiles"("clinic_id", "specialty_id", "is_available");

-- 6. Doctor actual attendance sessions
CREATE TABLE IF NOT EXISTS "clinic_doctor_sessions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "doctor_id" UUID NOT NULL,
  "session_date" DATE NOT NULL,
  "status" "DoctorSessionStatus" NOT NULL DEFAULT 'NOT_STARTED',
  "scheduled_start_at" TIMESTAMPTZ(3),
  "actual_start_at" TIMESTAMPTZ(3),
  "paused_at" TIMESTAMPTZ(3),
  "ended_at" TIMESTAMPTZ(3),
  "total_paused_minutes" INTEGER NOT NULL DEFAULT 0,
  "cancellation_reason" VARCHAR(500),
  "cancelled_by_user_id" UUID,
  "cancelled_at" TIMESTAMPTZ(3),
  "session_note" VARCHAR(300),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_doctor_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_doctor_sessions_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "clinic_doctor_sessions_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "clinic_doctor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_doctor_sessions_doctor_id_session_date_key" ON "clinic_doctor_sessions"("doctor_id", "session_date");
CREATE INDEX IF NOT EXISTS "clinic_doctor_sessions_clinic_id_session_date_status_idx" ON "clinic_doctor_sessions"("clinic_id", "session_date", "status");

-- 7. Extend clinic_appointments (nullable token_number during unpaid holds, queue_position, timestamps, disruption)
ALTER TABLE "clinic_appointments"
  ALTER COLUMN "token_number" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  ADD COLUMN IF NOT EXISTS "patient_profile_id" UUID,
  ADD COLUMN IF NOT EXISTS "source" "BookingSource" NOT NULL DEFAULT 'WEB',
  ADD COLUMN IF NOT EXISTS "idempotency_key" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "queue_position" INTEGER,
  ADD COLUMN IF NOT EXISTS "requeue_count" SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "reserved_until" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "eta_range_min" SMALLINT,
  ADD COLUMN IF NOT EXISTS "eta_range_max" SMALLINT,
  ADD COLUMN IF NOT EXISTS "eta_updated_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "checked_in_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "consultation_started_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "grace_expires_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "disruption_status" "DisruptionStatus",
  ADD COLUMN IF NOT EXISTS "disruption_reason" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "rescheduled_from_id" UUID;

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_appointments_idempotency_key_key" ON "clinic_appointments"("idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "clinic_appointments_rescheduled_from_id_key" ON "clinic_appointments"("rescheduled_from_id");
CREATE INDEX IF NOT EXISTS "clinic_appointments_clinic_id_doctor_id_appointment_date_status_idx"
  ON "clinic_appointments"("clinic_id", "doctor_id", "appointment_date", "status");
CREATE INDEX IF NOT EXISTS "clinic_appointments_reserved_until_status_idx" ON "clinic_appointments"("reserved_until", "status");

-- 8. Appointment state events
CREATE TABLE IF NOT EXISTS "clinic_appointment_state_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "appointment_id" UUID NOT NULL,
  "actor_user_id" UUID,
  "actor_role" VARCHAR(30),
  "event_type" VARCHAR(60) NOT NULL,
  "from_status" "AppointmentStatus",
  "to_status" "AppointmentStatus",
  "from_queue_pos" INTEGER,
  "to_queue_pos" INTEGER,
  "reason" VARCHAR(500),
  "metadata" JSONB,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_appointment_state_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_appointment_state_events_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "clinic_appointments"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "clinic_appointment_state_events_appointment_id_created_at_idx"
  ON "clinic_appointment_state_events"("appointment_id", "created_at");
CREATE INDEX IF NOT EXISTS "clinic_appointment_state_events_clinic_id_event_type_created_at_idx"
  ON "clinic_appointment_state_events"("clinic_id", "event_type", "created_at");

-- 9. Extend notification outbox
ALTER TABLE "clinic_notification_outbox"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  ADD COLUMN IF NOT EXISTS "channel_mode" VARCHAR(20) NOT NULL DEFAULT 'LIVE';
CREATE INDEX IF NOT EXISTS "clinic_notification_outbox_clinic_id_status_idx"
  ON "clinic_notification_outbox"("clinic_id", "status");

-- 10. Extend clinic_payments & create clinic_refund_requests
ALTER TABLE "clinic_payments"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  ADD COLUMN IF NOT EXISTS "recorded_by_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "receipt_number" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "is_cash_drawer_entry" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "mismatch_reason" VARCHAR(300),
  ADD COLUMN IF NOT EXISTS "reversed_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "reversed_by_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "reversal_reason" VARCHAR(300);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_payments_receipt_number_key" ON "clinic_payments"("receipt_number");
CREATE INDEX IF NOT EXISTS "clinic_payments_clinic_id_status_created_at_idx" ON "clinic_payments"("clinic_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS "clinic_refund_requests" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "payment_id" UUID NOT NULL,
  "appointment_id" UUID NOT NULL,
  "patient_id" UUID NOT NULL,
  "requested_by_user_id" UUID,
  "approved_by_user_id" UUID,
  "amount_paise" INTEGER NOT NULL,
  "reason" VARCHAR(300) NOT NULL,
  "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
  "idempotency_key" VARCHAR(128) NOT NULL,
  "provider_refund_id" VARCHAR(128),
  "failure_reason" VARCHAR(300),
  "processed_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_refund_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_refund_requests_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "clinic_refund_requests_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "clinic_payments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "clinic_refund_requests_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "clinic_appointments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "clinic_refund_requests_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "clinic_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_refund_requests_idempotency_key_key" ON "clinic_refund_requests"("idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "clinic_refund_requests_provider_refund_id_key" ON "clinic_refund_requests"("provider_refund_id");
CREATE INDEX IF NOT EXISTS "clinic_refund_requests_clinic_id_status_created_at_idx" ON "clinic_refund_requests"("clinic_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "clinic_refund_requests_appointment_id_idx" ON "clinic_refund_requests"("appointment_id");

-- 11. Consent records, zero-PHI audit logs & offline outage replay batches
CREATE TABLE IF NOT EXISTS "clinic_consent_records" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "user_id" UUID NOT NULL,
  "channel" VARCHAR(40) NOT NULL,
  "granted" BOOLEAN NOT NULL,
  "purpose" VARCHAR(120) NOT NULL,
  "recorded_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_consent_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_consent_records_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "clinic_consent_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "clinic_users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "clinic_consent_records_clinic_id_user_id_created_at_idx"
  ON "clinic_consent_records"("clinic_id", "user_id", "created_at");

CREATE TABLE IF NOT EXISTS "clinic_audit_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "actor_user_id" UUID,
  "actor_role" VARCHAR(30),
  "action" VARCHAR(80) NOT NULL,
  "resource_type" VARCHAR(60) NOT NULL,
  "resource_id" VARCHAR(80),
  "summary" VARCHAR(300) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_audit_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_audit_logs_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "clinic_audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "clinic_users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "clinic_audit_logs_clinic_id_created_at_idx" ON "clinic_audit_logs"("clinic_id", "created_at");
CREATE INDEX IF NOT EXISTS "clinic_audit_logs_resource_type_resource_id_idx" ON "clinic_audit_logs"("resource_type", "resource_id");

CREATE TABLE IF NOT EXISTS "clinic_offline_batches" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099',
  "staff_user_id" UUID,
  "local_temp_ref" VARCHAR(120) NOT NULL,
  "action_type" VARCHAR(40) NOT NULL,
  "payload" JSONB NOT NULL,
  "status" VARCHAR(30) NOT NULL DEFAULT 'SYNCED',
  "conflict_detail" VARCHAR(500),
  "resolved_appointment_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "clinic_offline_batches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "clinic_offline_batches_clinic_id_fkey" FOREIGN KEY ("clinic_id") REFERENCES "clinic_clinics"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "clinic_offline_batches_local_temp_ref_key" ON "clinic_offline_batches"("local_temp_ref");
CREATE INDEX IF NOT EXISTS "clinic_offline_batches_clinic_id_status_created_at_idx" ON "clinic_offline_batches"("clinic_id", "status", "created_at");
