# Clinic Appointment and Live Queue

React/Vite dashboard and an Express API backed by PostgreSQL and Prisma. The app includes patient registration and booking, specialty-based availability, doctor/staff queue controls, admin management, and optional consent-based WhatsApp notifications.

## Local development

Requirements: Node.js 24, npm, and Docker Compose.

1. Copy `.env.example` to `.env`. Replace the PostgreSQL password with a unique local value in both `POSTGRES_PASSWORD` and `DATABASE_URL`; set `JWT_SECRET` to at least 32 random bytes. Keep `.env` private.
2. Start PostgreSQL, apply migrations, and run the API:

   ```sh
   docker compose up -d db --wait
   npm ci
   npm run db:migrate:deploy
   npm run dev:api
   ```

3. In a second terminal, start the frontend:

   ```sh
   npm run dev
   ```

The Vite development server proxies `/api` to `http://127.0.0.1:3001`. The Compose database is bound to localhost and its data persists in the `clinic_pgdata` volume. The API serves the built frontend in production.

For a complete local Docker run, use `docker compose up --build -d --wait`. The app container applies pending migrations at startup. The Compose app and database ports are bound to localhost; its HTTP-only session cookie is configured for local HTTP. Render uses secure cookies over HTTPS.

The PostgreSQL Compose service is capped at 2 CPUs and 2 GB RAM, with conservative buffer/work-memory settings. The API connection pool is capped at 10 connections per instance; account for this per-instance limit when increasing the number of app replicas. PostgreSQL keeps its default `fsync` durability behavior, and the persistent volume remains unchanged. Put the Docker data directory on an SSD through the host's Docker settings when local disk performance requires it.

Indexes cover specialty/availability doctor lookup, doctor/date/status/token queue reads, patient appointment history, medical history, and notification retries. The appointment and queue read plans were checked with `EXPLAIN (ANALYZE, BUFFERS)` against the local database.

Run the full API/database workflow against a separate, temporary PostgreSQL database with Docker available:

```sh
npm run test:e2e
```

The script starts a disposable test database on localhost port 5433, applies migrations, exercises admin, doctor, and patient authentication and appointment flows, removes its generated records, and stops the test database. It never uses the persistent `clinic_pgdata` volume. WhatsApp credentials are disabled during this test, so no external messages are sent.

### Existing databases

The Prisma migrations create new `clinic_*` tables and leave the legacy `patients` and `appointments` tables untouched. On a fresh database, `npm run db:migrate:deploy` applies all migrations. If connecting to a non-empty legacy database that Prisma has not previously managed, mark the no-op baseline as applied once before deploying the remaining migrations:

```sh
npx prisma migrate resolve --applied 20261206185000_baseline_legacy_schema
npm run db:migrate:deploy
```

Back up existing databases before applying schema changes. Do not remove the Compose `clinic_pgdata` volume when updating the app.

## Initial administrator

Patient registration is public; admin, doctor, and staff accounts are managed by an administrator. To ensure the `admin@clinic.com` account exists, set a private `ADMIN_PASSWORD` of at least 12 characters and an `ADMIN_USERNAME` in `.env`, then run:

```sh
npm run db:seed-admin
```

The seed command creates the account only if that email is unused. It can also add the configured username to an existing admin account that does not yet have one; it never changes an existing password. If the email belongs to a non-admin user or another username is already assigned, the command fails without changing the account. `ADMIN_USERNAME` defaults to `admin@svt`; `ADMIN_FIRST_NAME` and `ADMIN_LAST_NAME` are optional and default to `Clinic` and `Administrator`. Sign in with the username or `admin@clinic.com`. The command never prints the password.

## API overview

- `GET /api/healthz` — database-backed health check.
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` — patient registration and cookie-based authentication.
- `GET /api/specialties`, `GET /api/slots?specialtyId=<id>&date=YYYY-MM-DD` — active specialties and available doctor slots.
- `POST /api/appointments`, `GET /api/appointments`, `PATCH /api/appointments/:id/status` — booking and authorized appointment/queue updates.
- `GET /api/queue/today?date=<YYYY-MM-DD>`, `GET /api/doctors/me`, `PATCH /api/doctors/me/availability` — doctor/staff queue operations. The queue date defaults to today.
- `POST /api/doctor/records` — saves symptoms, diagnosis, prescriptions, notes, and follow-up date while completing the doctor's active consultation.
- `GET /api/doctor/patient-history/:patientId` — shows prior visit records only when the authenticated doctor has an appointment with that patient.
- `GET /api/doctor/export` — downloads that doctor's visit records as a CSV file.
- `/api/admin/*` — administrator-only specialty, user, schedule, availability, and analytics endpoints.

Incoming API payloads are validated, and protected routes require authentication and the appropriate role. See the route modules in `server/` for request and response details.

Doctor history is kept in application memory only; it is not written to browser storage. A saved visit flags a returning patient when a prior visit record was created in the previous seven days. The production server compresses responses and caches fingerprinted Vite assets as immutable; the HTML shell is revalidated so deployments are not hidden by stale browser caches.

## Notifications and deployment

WhatsApp delivery is optional and disabled unless all required `META_*` settings are configured with valid Meta credentials and approved templates. Patients must opt in before messages are sent. No provider credentials are included in this repository.

GitHub Actions runs unit and isolated API/database end-to-end tests, lint, frontend/API builds, and a Docker image build. Render resources are described in `render.yaml`; deployment only runs when the `RENDER_DEPLOY_HOOK_URL` repository secret is configured. Review provider pricing, database backups, secrets, and operational requirements before deployment. This setup has not been independently security-certified and should not be treated as a claim of production or regulatory compliance.

## Checks

```sh
npm test
npm run lint
npm run build
```
