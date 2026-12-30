-- P0-1 & P0-3 schema guarantees: clinic walk-in queue cap, unreserved walk-in flag, help-desk clinic scope, and shared active-slot partial unique index
ALTER TABLE "clinic_clinics"
  ADD COLUMN IF NOT EXISTS "walk_in_daily_capacity" SMALLINT NOT NULL DEFAULT 20;

ALTER TABLE "clinic_appointments"
  ADD COLUMN IF NOT EXISTS "is_unreserved_walk_in" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "clinic_help_desk_tickets"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099';

CREATE INDEX IF NOT EXISTS "clinic_help_desk_tickets_clinic_id_status_created_at_idx"
  ON "clinic_help_desk_tickets"("clinic_id", "status", "created_at");

DROP INDEX IF EXISTS "clinic_appointments_active_slot_unique";
CREATE UNIQUE INDEX IF NOT EXISTS "clinic_appointments_active_slot_unique"
  ON "clinic_appointments"("doctor_id", "start_time")
  WHERE "status" NOT IN ('CANCELLED', 'NO_SHOW') AND "is_unreserved_walk_in" = false AND "is_emergency" = false;
