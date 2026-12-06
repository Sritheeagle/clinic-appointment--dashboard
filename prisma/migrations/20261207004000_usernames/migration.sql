ALTER TABLE "clinic_users"
ADD COLUMN "username" VARCHAR(50);

CREATE UNIQUE INDEX "clinic_users_username_key"
ON "clinic_users"("username");
