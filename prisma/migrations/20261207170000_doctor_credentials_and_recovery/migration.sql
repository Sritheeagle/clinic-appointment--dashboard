ALTER TABLE "clinic_users"
ADD COLUMN IF NOT EXISTS "last_login_at" TIMESTAMPTZ(3),
ADD COLUMN IF NOT EXISTS "password_reset_at" TIMESTAMPTZ(3);

CREATE TABLE IF NOT EXISTS "clinic_password_reset_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "requested_identifier" VARCHAR(254) NOT NULL,
    "note" VARCHAR(500),
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by_user_id" UUID,

    CONSTRAINT "clinic_password_reset_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "clinic_password_reset_requests_status_created_at_idx"
ON "clinic_password_reset_requests"("status", "created_at");

CREATE INDEX IF NOT EXISTS "clinic_password_reset_requests_user_id_status_idx"
ON "clinic_password_reset_requests"("user_id", "status");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'clinic_password_reset_requests_user_id_fkey'
    ) THEN
        ALTER TABLE "clinic_password_reset_requests"
        ADD CONSTRAINT "clinic_password_reset_requests_user_id_fkey"
        FOREIGN KEY ("user_id") REFERENCES "clinic_users"("id")
        ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
