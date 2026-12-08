-- Store patient gender on appointments and multi-step WhatsApp booking sessions.
ALTER TABLE "clinic_appointments"
  ADD COLUMN IF NOT EXISTS "patient_gender" VARCHAR(30);

ALTER TABLE "clinic_whatsapp_sessions"
  ADD COLUMN IF NOT EXISTS "patient_gender" VARCHAR(30);
