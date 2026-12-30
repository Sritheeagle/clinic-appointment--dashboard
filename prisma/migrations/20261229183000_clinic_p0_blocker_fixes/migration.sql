-- P0-1 & P0-3 schema guarantees: clinic walk-in queue cap, unreserved walk-in flag, help-desk clinic scope, conflict preservation, and shared active-slot partial unique index
ALTER TABLE "clinic_clinics"
  ADD COLUMN IF NOT EXISTS "walk_in_daily_capacity" SMALLINT NOT NULL DEFAULT 20;

ALTER TABLE "clinic_appointments"
  ADD COLUMN IF NOT EXISTS "is_unreserved_walk_in" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "clinic_help_desk_tickets"
  ADD COLUMN IF NOT EXISTS "clinic_id" UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000099';

-- Backfill clinic_id on pre-existing help desk tickets from the submitting user's clinic
UPDATE "clinic_help_desk_tickets" AS t
SET "clinic_id" = u."clinic_id"
FROM "clinic_users" AS u
WHERE t."user_id" = u."id"
  AND t."clinic_id" <> u."clinic_id";

CREATE INDEX IF NOT EXISTS "clinic_help_desk_tickets_clinic_id_status_created_at_idx"
  ON "clinic_help_desk_tickets"("clinic_id", "status", "created_at");

-- Preserve any pre-migration duplicate active bookings on the same (doctor_id, start_time) rather than deleting records.
-- The earliest confirmed/active booking keeps the reserved slot; subsequent colliding rows are moved to unreserved walk-in
-- queue tracking, tagged with PRE_MIGRATION_DUPLICATE_SLOT_CONFLICT, and audited in clinic_appointment_state_events.
DO $$
DECLARE
  conflict_row RECORD;
BEGIN
  FOR conflict_row IN
    WITH ranked AS (
      SELECT
        id,
        clinic_id,
        status,
        start_time,
        source,
        token_number,
        ROW_NUMBER() OVER (
          PARTITION BY doctor_id, start_time
          ORDER BY
            CASE WHEN status IN ('IN_CONSULTATION', 'IN_QUEUE', 'CONFIRMED') THEN 0 ELSE 1 END,
            confirmed_at ASC NULLS LAST,
            created_at ASC,
            id ASC
        ) AS rn
      FROM "clinic_appointments"
      WHERE "status" NOT IN ('CANCELLED', 'NO_SHOW')
        AND "is_unreserved_walk_in" = false
        AND "is_emergency" = false
    )
    SELECT id, clinic_id, status, start_time, source, token_number
    FROM ranked
    WHERE rn > 1
  LOOP
    UPDATE "clinic_appointments"
    SET
      "is_unreserved_walk_in" = true,
      "disruption_reason" = COALESCE("disruption_reason", 'PRE_MIGRATION_DUPLICATE_SLOT_CONFLICT')
    WHERE "id" = conflict_row.id;

    INSERT INTO "clinic_appointment_state_events" (
      "id",
      "clinic_id",
      "appointment_id",
      "actor_role",
      "event_type",
      "from_status",
      "to_status",
      "reason",
      "metadata",
      "created_at"
    )
    VALUES (
      md5(conflict_row.id::text || ':pre_migration_conflict')::uuid,
      conflict_row.clinic_id,
      conflict_row.id,
      'SYSTEM_MIGRATION',
      'PRE_MIGRATION_DUPLICATE_SLOT_CONFLICT',
      conflict_row.status,
      conflict_row.status,
      'Preserved pre-migration overlapping slot booking without deleting record; flagged for staff review.',
      jsonb_build_object(
        'originalStartTime', conflict_row.start_time,
        'source', conflict_row.source,
        'tokenNumber', conflict_row.token_number
      ),
      NOW()
    )
    ON CONFLICT ("id") DO NOTHING;
  END LOOP;
END $$;

DROP INDEX IF EXISTS "clinic_appointments_active_slot_unique";
CREATE UNIQUE INDEX IF NOT EXISTS "clinic_appointments_active_slot_unique"
  ON "clinic_appointments"("doctor_id", "start_time")
  WHERE "status" NOT IN ('CANCELLED', 'NO_SHOW') AND "is_unreserved_walk_in" = false AND "is_emergency" = false;
