-- Add an index for admin/date-based appointment filtering.
CREATE INDEX "clinic_appointments_appointment_date_status_idx"
  ON "clinic_appointments"("appointment_date", "status");

CREATE TABLE "clinic_medical_history" (
    "id" UUID NOT NULL,
    "appointment_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "patient_id" UUID NOT NULL,
    "symptoms" TEXT NOT NULL,
    "diagnosis" TEXT NOT NULL,
    "prescriptions" TEXT,
    "notes" TEXT,
    "follow_up_date" DATE,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clinic_medical_history_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "clinic_medical_history_appointment_id_key"
  ON "clinic_medical_history"("appointment_id");
CREATE INDEX "clinic_medical_history_patient_id_created_at_idx"
  ON "clinic_medical_history"("patient_id", "created_at");
CREATE INDEX "clinic_medical_history_doctor_id_created_at_idx"
  ON "clinic_medical_history"("doctor_id", "created_at");

ALTER TABLE "clinic_medical_history"
  ADD CONSTRAINT "clinic_medical_history_appointment_id_fkey"
  FOREIGN KEY ("appointment_id") REFERENCES "clinic_appointments"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "clinic_medical_history"
  ADD CONSTRAINT "clinic_medical_history_doctor_id_fkey"
  FOREIGN KEY ("doctor_id") REFERENCES "clinic_doctor_profiles"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "clinic_medical_history"
  ADD CONSTRAINT "clinic_medical_history_patient_id_fkey"
  FOREIGN KEY ("patient_id") REFERENCES "clinic_users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
