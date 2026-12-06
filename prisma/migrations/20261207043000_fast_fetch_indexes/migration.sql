-- Speed up admin role-filtered user lists and patient ordered appointment fetches.
CREATE INDEX IF NOT EXISTS "clinic_users_role_is_active_idx"
  ON "clinic_users"("role", "is_active");

CREATE INDEX IF NOT EXISTS "clinic_appointments_patient_id_appointment_date_start_time_to_idx"
  ON "clinic_appointments"("patient_id", "appointment_date", "start_time", "token_number");
