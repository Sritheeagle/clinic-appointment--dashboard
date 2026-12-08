# Carepoint Clinic — Appointment, Live OP Queue & WhatsApp Bot

Full-stack Outpatient (OP) clinic management platform built with **React**, **Vite**, **Express**, **PostgreSQL**, and **Prisma**. It connects patients, doctors, clinic administrators, **Razorpay / UPI payments**, and the **Meta WhatsApp Cloud API** into a real-time synchronized queue and consultation workflow.

---

## Portal Directory & Access

| Portal | Route | Authentication Identifier | Primary Users |
| --- | --- | --- | --- |
| **Patient Portal** | `/` | Email or mobile number | Patients booking self or family visits |
| **Doctor Portal** | `/doctor/login` | Doctor email or username | Practitioners managing active OP queues |
| **Admin / Staff Portal** | `/admin/login` | Admin username (`admin@svt`) or email | Operations & reception administrators |
| **WhatsApp OP Bot** | Webhook `/api/webhooks/whatsapp` | Verified WhatsApp mobile number | Patients booking & tracking tokens on chat |

---

## 1. Unified Sign-In & Portal Switcher

![Unified Login Portal](./docs/images/01-login-portal.png)

1. Navigate to `/` (Patient), `/doctor/login` (Doctor), or `/admin/login` (Admin/Staff), or switch directly using the top segmented tabs (**Patient Login**, **Doctor Login**, **Admin / Staff**).
2. Sessions use HTTP-only signed JWT cookies (`JWT_SECRET`, `COOKIE_SECURE`).
3. New patients click **Create an account** to self-register with optional **WhatsApp notification consent** (`POST /api/auth/register`).
4. Doctors who forget their credentials can trigger an alert directly from `/doctor/login` (**Forgot password?** -> `POST /api/auth/forgot-password`), notifying the Admin Portal immediately.

---

## 2. Patient Portal Workflow

### Step 1: Overview, Live Token Tracker & Booking

![Patient Overview and Booking Dashboard](./docs/images/02-patient-dashboard.png)

1. **Track Active OP Token in Real Time:** When an appointment is `CONFIRMED` or `IN_QUEUE`, the **Live token tracker** card compares the patient's token (`#2 EMERGENCY`) against the doctor's active consultation token (`Doctor serving`), shows a **Live wait countdown**, and updates estimated start times dynamically.
2. **Select Specialty & Appointment Date:** Pick an active department (e.g., `Dentistry`, `Dermatology`) and target date. Available slots automatically exclude completed visits, conflicting bookings, inactive doctors, and configured daily break windows.
3. **Book for Self or Family Member (`Family OP`):**
   - Use **Book OP for** to choose yourself or a saved family dependant.
   - Click **+ Add family member** to create a dependant profile (`POST /api/dependants` — Full name, Relationship, Gender, Age), available both on the web portal and WhatsApp Family OP.
4. **Lock Slot & Confirm:** Pick an open time slot under an available doctor, optionally add reported health issue / vitals notes, and confirm (`POST /api/appointments`). Requests made while offline are safely buffered by the Service Worker and synced upon reconnect.

---

### Step 2: Visit History, Consultation Sync & UPI Payment

![Patient History, Synced Consultation Notes, and UPI Payment](./docs/images/03-patient-history-upi.png)

1. **UPI Payment Initiation & Verification (`Pending` Appointments):**
   - Appointments awaiting fee settlement display a **Consultation payment** banner (`#3 Family: Aarav Kumar (Son)` above).
   - Click **Pay OP Fee (UPI)** or **Open UPI / Payment Link** (`POST /api/payments/initiate`) to launch Razorpay / UPI deep link (`CLINIC_UPI_VPA`).
   - Click **Verify Payment Status** (`POST /api/payments/:id/reconcile`) or let the Razorpay webhook (`POST /api/webhooks/razorpay`) verify the signature (`HMAC-SHA256`) and mark the booking `CAPTURED`. Use **Retry Payment** with safe idempotency keys if an attempt lapses.
2. **Manage Upcoming Visits:** Active slots can be moved via **Reschedule** (`POST /api/appointments/:id/reschedule`) or released cleanly via **Cancel** (`PATCH /api/appointments/:id/status`).
3. **Synced Clinical Notes & Prescriptions:** As soon as a doctor completes a visit, the patient's card displays **Consultation notes** (`Diagnosis`, `Symptoms`, `Medications`, and `Treatment notes` — see Token `#1 COMPLETED` above).
4. **Consent Controls:** Toggle **WhatsApp appointment updates** (`PATCH /api/auth/whatsapp-consent`) anytime from history or preferences.

---

## 3. Doctor Portal Workflow

![Doctor Dashboard with Live Queue, Alerts, and Completed Visits](./docs/images/04-doctor-dashboard.png)

1. **Availability Toggle & 5-Second Live Sync:**
   - Doctors sign in at `/doctor/login` and toggle **Available for appointments** (`PATCH /api/doctors/me/availability`) to appear in live Web & WhatsApp booking slots.
   - **Today's OP queue** refreshes every 5 seconds with instant filters (`All`, `Confirmed`, `Waiting`, `In consultation`).
2. **Emergency Priority & Family Badges:**
   - Emergency walk-ins or WhatsApp Emergency OP patients trigger a red **EMERGENCY OP ALERT** banner and sort to the front of the active queue with vitals (`BP 155/95, Pain 9/10`).
   - Bookings created for relatives display clear **`Family (<Relationship>)`** badges alongside patient age, gender, and reported issue.
3. **Call Next Patient (WhatsApp Room Alert):**
   - Click **Call Next Patient** (`POST /api/doctor/call-next`) to advance the next prioritized patient and automatically dispatch a Meta WhatsApp room-ready notification (respecting consent & circuit-breaker safeguards).
4. **Visit Progression & Patient History:**
   - Move patients cleanly across `Check in` -> `Start visit` -> consultation completion, or mark `No-show`.
   - Click **View history** (`GET /api/doctor/patient-history/:patientId`) to review prior diagnoses and prescriptions for any patient booked with that doctor.
5. **Consultation Notes, Quick Rx Templates & Voice Dictation:**
   - Inside the active consultation modal, fill or edit **Symptoms**, **Diagnosis**, **Prescriptions**, **Treatment notes**, and **Follow-up date** (`POST /api/doctor/records` or `PUT /api/doctor/records/:appointmentId`).
   - Apply one-click **Quick prescription templates**, save personalized regimens via **Save custom template** (`localStorage`), or use browser **Start voice dictation** (`SpeechRecognition` / `webkitSpeechRecognition`) targeted to the selected clinical text field.
6. **Export Records:** Click **Export to Excel/CSV** (`GET /api/doctor/export`) anytime to download structured clinical visit logs.

---

## 4. Admin Portal Workflow

### Step 1: Operations Overview, Emergency & WhatsApp Help Desk Escalations

![Admin Operations Overview](./docs/images/05-admin-overview.png)

1. **Real-Time Clinical KPIs:** Monitor **Total OPs Today**, **Active OP Queue**, **Available Doctors**, and **Active Specialties**.
2. **Urgent Alert Banners:**
   - **EMERGENCY OP PRIORITY ALERT:** Immediately highlights active emergency tokens and vitals with one-click jump to **View Emergency Queue**.
   - **WhatsApp Help Desk Requests:** Displays patients who selected `Contact Staff` / `Help Desk` in WhatsApp along with their latest message; click **Mark Resolved** (`PATCH /api/help-desk/:id/resolve`) to close the ticket and allow automated bot replies again.
   - **Password Recovery Notice:** Alerts admins whenever a doctor clicks **Forgot password?** with an **Open Settings** shortcut.
3. **Doctor Workload & Full Queue Control:** Inspect live queue depth per practitioner, toggle availability (**Set unavailable** / **Available**), or open **Booked OP patients (Today & Upcoming)** to manage across days.

---

### Step 2: Team Onboarding & Weekly OP Schedules

![Admin Team Directory, Onboarding, and Schedule Editor](./docs/images/06-admin-team-schedules.png)

1. **Instant Doctor & Staff Onboarding:** Create doctor or reception staff accounts from **Doctor onboarding** (`POST /api/admin/users`). New doctors automatically receive default **Monday–Saturday `09:00–17:00`** OP schedules (with `12:00–13:00` break window) so they appear immediately in both Web and WhatsApp slot pickers.
2. **Team Directory Controls:** Toggle availability, `Deactivate` / reactivate accounts, or safely remove test staff (`Delete`).
3. **Per-Day Weekly Schedule Editor:** Select any **Doctor** and **Day of week**, configure `Start time`, `End time`, `Break starts`, `Break ends`, `Slot length (minutes)`, and `Average consultation (minutes)` (`PATCH /api/admin/doctors/:doctorId/schedule/:dayOfWeek`).

---

### Step 3: Credentials, Password Recovery, Departments & Maintenance

![Admin Settings — Recovery Alerts, Credentials Manager, Departments, Maintenance](./docs/images/07-admin-settings.png)

1. **Resolve Password Recovery Alerts:** Inspect open doctor reset requests (`Arjun Mehta · RECOVERY OPEN`) with timestamp and practitioner note; click **Reset password** to set a temporary password directly (`POST /api/admin/doctors/:doctorId/password`) or **Dismiss**.
2. **Doctor Credentials Manager:** Audit practitioner email, phone (`+91...`), specialty, last sign-in timestamp, and last password reset timestamp; update identifiers (`Edit credentials`) or **Overwrite password** immediately.
3. **Departments & Specialties:** Create new OP departments or activate/deactivate existing ones (`/api/admin/specialties`).
4. **QA / Demo Maintenance:** Click **Clean demo data** (`POST /api/admin/demo-cleanup`) to clear synthetic test doctors, patients, and demo appointments without touching production data.

---

## 5. WhatsApp Bot & Automated Alerts Workflow

![Carepoint Clinic WhatsApp Bot End-to-End Workflow](./docs/images/08-whatsapp-bot-workflow.png)

Patients can complete end-to-end OP booking, triage, payment, and token tracking natively inside WhatsApp via `POST /api/webhooks/whatsapp` (verified with `META_APP_SECRET` HMAC-SHA256 signatures and `META_VERIFY_TOKEN` webhook challenge).

```mermaid
flowchart TD
    U["Patient sends message<br/>(Hi / Menu / Emergency / Family OP / Contact Staff)"] --> V{"Webhook HMAC Valid &<br/>Not Silent Ack (Ok/Thanks)?"}
    V -- "Silent Ack (Ok/👍)" --> IGN["Ignore cleanly without re-opening menu"]
    V -- "Global Reset (Reset / Start Fresh)" --> MM["Main Menu Interactive Buttons<br/>[OP Availability] [Emergency OP] [Family OP] + [Contact Staff]"]
    V -- "Paused mid-flow + Hi / Menu" --> REC["Session Recovery Card<br/>[Continue Booking] [Start Fresh] [Contact Staff]"]
    V -- "Contact Staff / Help Desk" --> HD["Log OPEN Help Desk Ticket in Admin Overview<br/>& pause automated bot replies until resolved"]

    MM -- "OP Availability" --> RP{"Returning Mobile<br/>Profile Found?"}
    RP -- "Yes" --> FAST["Returning Patient Shortcut<br/>Pre-fill profile -> Ask Health Issue only"]
    RP -- "No" --> NEWP["Collect Name, Gender, Age, Health Issue"]

    MM -- "Emergency OP" --> EM["Collect Urgency Vitals (BP, pain/symptoms)<br/>Assign Priority Top-of-Queue Token + Admin Alert"]
    MM -- "Family OP" --> FAM["Pick saved Dependant or add new Family Member"]

    FAST --> SLOT["Interactive Specialty & Available Slot Picker"]
    NEWP --> SLOT
    EM --> SLOT
    FAM --> SLOT

    SLOT --> PAY{"Payment Required /<br/>UPI Link Enabled?"}
    PAY -- "Yes" --> UPI["Send Razorpay / UPI Payment Link<br/>Hold slot until CAPTURED webhook/reconcile"]
    PAY -- "No / Captured" --> CONF["Confirm OP Token + Send Summary<br/>Queue 2-Hour Reminder & Doctor Call-Next Alerts"]
    UPI --> CONF
```

### Supported WhatsApp Bot Capabilities

- **Interactive Quick-Reply Main Menu:** Offers `[OP Availability]`, `[Emergency OP]`, `[Family OP]`, plus `Contact Staff` fallback.
- **Returning Patient Shortcut:** Recognizes existing patient phone numbers, skips redundant demographic questions, and jumps straight to Health Issue -> Specialty/Slot selection.
- **Emergency OP Triage & Priority Alert:** Collects urgency vitals and flags the appointment at the front of the doctor's queue while pushing an immediate alert to both the **Doctor Dashboard** and **Admin Overview**.
- **Family OP Dependants:** Lists saved family dependants linked to the user's phone or guides registration of a new relative right inside WhatsApp.
- **Mid-Flow Session Recovery:** If a patient pauses mid-booking and sends `Hi`, `Hello`, or `Menu`, the bot offers `[Continue Booking]`, `[Start Fresh]`, or `[Contact Staff]` instead of losing progress or trapping them in a broken prompt.
- **Human Help Desk Escalation:** Typing `Contact Staff`, `Help Desk`, `Help`, or `Agent` creates an `OPEN` ticket on the Admin Overview and silences bot auto-replies until staff click **Mark Resolved**.
- **Silent Acknowledgment Filter:** Gratitude/closure messages (`Ok`, `Thanks`, `Thank you`, `Noted`, `👍`) do not spuriously restart a booking flow.
- **Automated Notification Workers:** Background queue workers (`NOTIFICATION_WORKER_CONCURRENCY`) dispatch confirmation summaries, `Call Next Patient` room alerts, schedule delay notifications, and **2-Hour Pre-Appointment Reminders** guarded by an idempotent `reminderSentAt` stamp.

---

## Resilience, Payments & Security

- **TLS 1.3 Razorpay Client + Circuit Breaker:** Outbound payment gateway requests use `https.Agent({ minVersion: 'TLSv1.3' })`, exponential backoff retries, idempotency keys (`idempotencyKey`), and circuit-breaker isolation (`/api/healthz` exposes live `metaWhatsApp` and `paymentGateway` circuit states).
- **Webhook Authenticity:** Meta WhatsApp (`X-Hub-Signature-256`) and Razorpay (`X-Razorpay-Signature`) webhooks verify HMAC-SHA256 signatures using timing-safe comparison when configured (`META_APP_SECRET`, `RAZORPAY_WEBHOOK_SECRET`).
- **Rate Limiting & Validation:** Auth, booking, and webhook endpoints enforce Zod schema validation, plain-text sanitization, and optional Upstash Redis distributed rate limiting (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`).

---

## Local Development

**Requirements:** Node.js 24+, npm, and Docker Compose (or PostgreSQL 17+).

1. Install dependencies:
   ```sh
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in database credentials and a strong random `JWT_SECRET` (at least 32 characters):
   ```sh
   cp .env.example .env
   ```
3. Start PostgreSQL and wait until healthy:
   ```sh
   docker compose up -d db
   ```
4. Generate Prisma client, apply migrations, and seed the default Admin account (`Admin@svt`):
   ```sh
   npm run db:generate
   npm run db:migrate
   npm run db:seed-admin
   ```
   *(Set `ADMIN_PASSWORD` in `.env` before running `npm run db:seed-admin` if provisioning the admin user for the first time.)*
5. Run API and Vite dev servers in separate terminals:
   ```sh
   npm run dev:api
   npm run dev
   ```

To run the full containerized stack via Docker Compose:
```sh
docker compose up --build
```

---

## API Overview

- **Health & Meta Verification**
  - `GET /api/healthz` — database-backed health check reporting `metaWhatsApp` and `paymentGateway` circuit-breaker states.
- **Authentication & Preferences**
  - `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
  - `POST /api/auth/forgot-password` — creates a practitioner recovery alert visible in Admin Settings.
  - `PATCH /api/auth/whatsapp-consent` — toggles WhatsApp notifications.
- **Patient Booking, Dependants & Payments**
  - `GET /api/specialties`, `GET /api/slots?specialtyId=<id>&date=YYYY-MM-DD`
  - `GET /api/dependants`, `POST /api/dependants`
  - `POST /api/appointments`, `GET /api/appointments`, `POST /api/appointments/:id/reschedule`, `PATCH /api/appointments/:id/status`
  - `GET /api/payments/appointment/:appointmentId`, `POST /api/payments/initiate`, `POST /api/payments/:id/reconcile`, `POST /api/payments/appointment/:appointmentId/verify` (Staff/Admin OP verification)
- **Doctor & Staff Queue Operations**
  - `GET /api/queue/today?date=<YYYY-MM-DD>`, `GET /api/doctors/me`, `PATCH /api/doctors/me/availability`
  - `POST /api/doctor/call-next` — alerts the next active OP token via WhatsApp & updates queue state.
  - `POST /api/doctor/records`, `PUT /api/doctor/records/:appointmentId`, `GET /api/doctor/patient-history/:patientId`, `GET /api/doctor/export`
- **Admin Operations**
  - `GET /api/admin/analytics`, `GET /api/admin/specialties`, `POST /api/admin/specialties`, `PATCH /api/admin/specialties/:id`
  - `POST /api/admin/users`, `GET /api/admin/staff`, `PATCH /api/admin/staff/:id`
  - `PATCH /api/admin/doctors/:doctorId/schedule/:dayOfWeek`
  - `PATCH /api/admin/doctors/:doctorId/credentials`, `POST /api/admin/doctors/:doctorId/password`
  - `GET /api/admin/password-reset-requests`, `PATCH /api/admin/password-reset-requests/:id/dismiss`
  - `GET /api/help-desk`, `PATCH /api/help-desk/:id/resolve`
  - `POST /api/admin/demo-cleanup`
- **Webhooks**
  - `GET /api/webhooks/whatsapp`, `POST /api/webhooks/whatsapp` — Meta Cloud API verification and interactive OP bot webhook.
  - `POST /api/webhooks/razorpay` — HMAC-SHA256 verified Razorpay payment capture/failure webhook.

---

## Verification & Checks

```sh
npm test
npm run lint
npm run build
```
