-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('PATIENT', 'DOCTOR', 'STAFF', 'ADMIN');

-- CreateEnum
CREATE TYPE "AppointmentStatus" AS ENUM ('PENDING', 'CONFIRMED', 'IN_QUEUE', 'IN_CONSULTATION', 'COMPLETED', 'CANCELLED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('BOOKING_CONFIRMATION', 'QUEUE_READY', 'DELAY_ALERT');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'SKIPPED', 'FAILED');

-- CreateTable
CREATE TABLE "clinic_users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "phone" VARCHAR(20),
    "password_hash" VARCHAR(255) NOT NULL,
    "first_name" VARCHAR(80) NOT NULL,
    "last_name" VARCHAR(80) NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'PATIENT',
    "whatsapp_consent" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "clinic_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clinic_specialties" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(500),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clinic_specialties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clinic_doctor_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "specialty_id" UUID NOT NULL,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "average_consultation_minutes" INTEGER NOT NULL DEFAULT 15,

    CONSTRAINT "clinic_doctor_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clinic_doctor_schedules" (
    "id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "day_of_week" SMALLINT NOT NULL,
    "start_time" TIME(0) NOT NULL,
    "end_time" TIME(0) NOT NULL,
    "break_start" TIME(0),
    "break_end" TIME(0),
    "slot_duration_minutes" SMALLINT NOT NULL DEFAULT 15,

    CONSTRAINT "clinic_doctor_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clinic_appointments" (
    "id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "specialty_id" UUID NOT NULL,
    "appointment_date" DATE NOT NULL,
    "start_time" TIMESTAMPTZ(3) NOT NULL,
    "end_time" TIMESTAMPTZ(3) NOT NULL,
    "status" "AppointmentStatus" NOT NULL DEFAULT 'CONFIRMED',
    "token_number" INTEGER NOT NULL,
    "estimated_start_time" TIMESTAMPTZ(3),
    "delay_notified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "clinic_appointments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clinic_doctor_queue_days" (
    "doctor_id" UUID NOT NULL,
    "queue_date" DATE NOT NULL,
    "delay_buffer_minutes" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "clinic_doctor_queue_days_pkey" PRIMARY KEY ("doctor_id","queue_date")
);

-- CreateTable
CREATE TABLE "clinic_notification_outbox" (
    "id" UUID NOT NULL,
    "appointment_id" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "status" "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "dedupe_key" VARCHAR(200) NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMPTZ(3),
    "sent_at" TIMESTAMPTZ(3),
    "last_error" VARCHAR(500),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clinic_notification_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "clinic_users_email_key" ON "clinic_users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "clinic_users_phone_key" ON "clinic_users"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "clinic_specialties_name_key" ON "clinic_specialties"("name");

-- CreateIndex
CREATE UNIQUE INDEX "clinic_doctor_profiles_user_id_key" ON "clinic_doctor_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "clinic_doctor_schedules_doctor_id_day_of_week_key" ON "clinic_doctor_schedules"("doctor_id", "day_of_week");

-- CreateIndex
CREATE INDEX "clinic_appointments_doctor_id_appointment_date_status_token_idx" ON "clinic_appointments"("doctor_id", "appointment_date", "status", "token_number");

-- CreateIndex
CREATE INDEX "clinic_appointments_patient_id_appointment_date_idx" ON "clinic_appointments"("patient_id", "appointment_date");

-- CreateIndex
CREATE UNIQUE INDEX "clinic_appointments_doctor_id_appointment_date_token_number_key" ON "clinic_appointments"("doctor_id", "appointment_date", "token_number");

-- CreateIndex
CREATE UNIQUE INDEX "clinic_notification_outbox_dedupe_key_key" ON "clinic_notification_outbox"("dedupe_key");

-- CreateIndex
CREATE INDEX "clinic_notification_outbox_status_next_attempt_at_idx" ON "clinic_notification_outbox"("status", "next_attempt_at");

-- AddForeignKey
ALTER TABLE "clinic_doctor_profiles" ADD CONSTRAINT "clinic_doctor_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "clinic_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_doctor_profiles" ADD CONSTRAINT "clinic_doctor_profiles_specialty_id_fkey" FOREIGN KEY ("specialty_id") REFERENCES "clinic_specialties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_doctor_schedules" ADD CONSTRAINT "clinic_doctor_schedules_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "clinic_doctor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_appointments" ADD CONSTRAINT "clinic_appointments_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "clinic_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_appointments" ADD CONSTRAINT "clinic_appointments_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "clinic_doctor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_appointments" ADD CONSTRAINT "clinic_appointments_specialty_id_fkey" FOREIGN KEY ("specialty_id") REFERENCES "clinic_specialties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_doctor_queue_days" ADD CONSTRAINT "clinic_doctor_queue_days_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "clinic_doctor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clinic_notification_outbox" ADD CONSTRAINT "clinic_notification_outbox_appointment_id_fkey" FOREIGN KEY ("appointment_id") REFERENCES "clinic_appointments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
